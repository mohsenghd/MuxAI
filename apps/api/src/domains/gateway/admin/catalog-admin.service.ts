import { Inject, Injectable } from '@nestjs/common';
import { AppError, BPS_DENOMINATOR, CLOCK, usdDecimalToNano } from '@muxai/contracts';
import type {
  AdminModelDto,
  AdminRouteDto,
  Clock,
  CreateModel,
  CreateRoute,
  CreateRouteCost,
  ModelCapabilities,
  Principal,
  RouteCostDto,
  UnitPrices,
  UpdateModel,
  UpdateRoute,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import type { AiModel, GatewayProvider, ProviderRoute, RouteCostVersion } from '@muxai/database';
import { SYNTHETIC_MODEL_PREFIX } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import {
  capabilitiesSchema,
  isCapacityProvider,
  isDemoProvider,
  isSyntheticSupply,
  mediaOf,
  overridesSchema,
  supplierPricesOf,
  toUnitCosts,
} from '../catalog.service.ts';
import { DemoCatalogService } from '../demo-catalog.service.ts';
import { toPricesDto } from '../mappers.ts';
import { isContractedKind } from '../provider-kinds.ts';
import { AuditedChanges } from './audited-changes.service.ts';
import { defined, managedUnderSupply, uniqueOr } from './support.ts';

type RouteRow = ProviderRoute & { provider: { name: string }; costVersions: RouteCostVersion[] };
type ModelRow = AiModel & { routes: RouteRow[] };

/** Clocks of operator and server may differ a little. */
const PAST_TOLERANCE_MS = 60_000;

@Injectable()
export class CatalogAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: AuditedChanges,
    private readonly demoCatalog: DemoCatalogService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async listModels(): Promise<AdminModelDto[]> {
    await this.demoCatalog.ensure();
    const models = await this.prisma.client.aiModel.findMany({
      orderBy: { id: 'asc' },
      include: {
        routes: { include: this.routeInclude(), orderBy: [{ priority: 'asc' }, { id: 'asc' }] },
      },
    });
    return models.map((model) => toModelDto(model));
  }

  async createModel(principal: Principal, input: CreateModel): Promise<AdminModelDto> {
    await uniqueOr('MODEL_EXISTS', 'A model with this ID exists.', () =>
      this.changes.run(principal, async (tx, note) => {
        await tx.aiModel.create({ data: { ...modelData(input), enabled: false } });
        await note({
          action: 'model.created',
          targetType: 'model',
          targetId: input.id,
          metadata: { ...input },
        });
      }),
    );
    return this.getModel(input.id);
  }

  async updateModel(principal: Principal, id: string, input: UpdateModel): Promise<AdminModelDto> {
    const current = await this.getModel(id);
    // Name and capabilities of a demo model carry the "demo" label and must stay truthful.
    if (current.demo && Object.keys(input).some((key) => key !== 'enabled')) throw demoFixture();
    await this.changes.run(principal, async (tx, note) => {
      await tx.aiModel.update({ where: { id }, data: modelData(input) });
      await note({
        action: 'model.updated',
        targetType: 'model',
        targetId: id,
        metadata: { changes: input },
      });
    });
    return this.getModel(id);
  }

  async createRoute(principal: Principal, input: CreateRoute): Promise<AdminRouteDto> {
    const [model, provider] = await Promise.all([
      this.getModel(input.modelId),
      this.prisma.client.gatewayProvider.findUnique({ where: { id: input.providerId } }),
    ]);
    if (!provider) throw AppError.notFound('Provider not found');
    if (isContractedKind(provider.kind)) throw managedUnderSupply();
    if (!fitsProvider(model, provider)) throw demoFixture();
    const { modelId, providerId, upstreamModel, disabledCapabilities, options, ...fields } = input;
    const id = await uniqueOr(
      'ROUTE_EXISTS',
      'This model is already mapped to this upstream model.',
      () =>
        this.changes.run(principal, async (tx, note) => {
          const route = await tx.providerRoute.create({
            data: {
              modelId,
              providerId,
              upstreamModel,
              capabilityOverrides: toOverrides(disabledCapabilities ?? []),
              options: defined(options ?? {}),
              ...defined(fields),
              // Last: switching on is a guarded step of its own.
              enabled: false,
            },
          });
          await note({
            action: 'route.created',
            targetType: 'route',
            targetId: route.id,
            metadata: { ...input },
          });
          return route.id;
        }),
    );
    return this.getRoute(id);
  }

  async updateRoute(principal: Principal, id: string, input: UpdateRoute): Promise<AdminRouteDto> {
    const current = await this.getRoute(id);
    await this.assertNotContracted(current.providerId);
    if (input.enabled && !current.currentCost && !(await this.isCapacityRoute(id))) {
      throw AppError.conflict(
        'ROUTE_COST_MISSING',
        'Record the cost of this route before enabling it.',
      );
    }
    const { disabledCapabilities, options, ...fields } = input;
    await this.changes.run(principal, async (tx, note) => {
      await tx.providerRoute.update({
        where: { id },
        data: {
          ...defined(fields),
          ...(disabledCapabilities
            ? { capabilityOverrides: toOverrides(disabledCapabilities) }
            : {}),
          ...(options ? { options: defined(options) } : {}),
        },
      });
      await note({
        action: 'route.updated',
        targetType: 'route',
        targetId: id,
        metadata: { changes: input },
      });
    });
    return this.getRoute(id);
  }

  async listCosts(routeId: string): Promise<RouteCostDto[]> {
    const { currentCost } = await this.getRoute(routeId);
    const versions = await this.prisma.client.routeCostVersion.findMany({
      where: { routeId },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    });
    return versions.map((version) => toCostDto(version, version.id === currentCost?.id));
  }

  /** Adds an immutable version; usage already recorded keeps the version it was served with. */
  async addCost(
    principal: Principal,
    routeId: string,
    input: CreateRouteCost,
  ): Promise<RouteCostDto> {
    await this.assertNotContracted((await this.getRoute(routeId)).providerId);
    const now = this.clock.now();
    const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : now;
    if (effectiveFrom.getTime() < now.getTime() - PAST_TOLERANCE_MS) {
      throw AppError.badRequest('VALIDATION_ERROR', 'effectiveFrom must not be in the past.');
    }
    const supplier = Object.fromEntries(
      Object.entries(defined(input.supplierPrices)).map(([key, value]) => [
        key,
        usdDecimalToNano(value),
      ]),
    ) as unknown as UnitPrices;
    const factor = BPS_DENOMINATOR + BigInt(input.procurementFeeBps);
    // Rounded up: a cost is never understated.
    const landed = Object.fromEntries(
      Object.entries(supplier).map(([key, value]) => [
        key,
        ((value as bigint) * factor + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR,
      ]),
    ) as unknown as UnitPrices;
    const created = await this.changes.run(principal, async (tx, note) => {
      const version = await tx.routeCostVersion.create({
        data: {
          routeId,
          ...landed,
          supplierPrices: Object.fromEntries(
            Object.entries(supplier).map(([key, value]) => [key, String(value)]),
          ),
          feeBps: input.procurementFeeBps,
          effectiveFrom,
          source: input.source,
          createdBy: principal.kind === 'session' ? principal.userId : null,
        },
      });
      await note({
        action: 'route.cost_added',
        targetType: 'route',
        targetId: routeId,
        metadata: {
          versionId: version.id,
          supplierPrices: input.supplierPrices,
          procurementFeeBps: input.procurementFeeBps,
          effectiveFrom: effectiveFrom.toISOString(),
        },
      });
      return version;
    });
    return toCostDto(created, (await this.getRoute(routeId)).currentCost?.id === created.id);
  }

  private async getModel(id: string): Promise<AdminModelDto> {
    const model = await this.prisma.client.aiModel.findUnique({
      where: { id },
      include: {
        routes: { include: this.routeInclude(), orderBy: [{ priority: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!model) throw AppError.notFound('Model not found');
    return toModelDto(model);
  }

  private async getRoute(id: string): Promise<AdminRouteDto> {
    const route = await this.prisma.client.providerRoute.findUnique({
      where: { id },
      include: this.routeInclude(),
    });
    if (!route) throw AppError.notFound('Route not found');
    return toRouteDto(route);
  }

  private async assertNotContracted(providerId: string): Promise<void> {
    const provider = await this.prisma.client.gatewayProvider.findUnique({
      where: { id: providerId },
      select: { kind: true },
    });
    if (isContractedKind(provider?.kind ?? '')) throw managedUnderSupply();
  }

  /** Its cost is the planning rate of each supply account, not a cost of the route. */
  private async isCapacityRoute(id: string): Promise<boolean> {
    const route = await this.prisma.client.providerRoute.findUnique({
      where: { id },
      select: { provider: { select: { supplyType: true } } },
    });
    return route !== null && isCapacityProvider(route.provider);
  }

  /** Latest cost version already in effect. */
  private routeInclude() {
    return {
      provider: { select: { name: true } },
      costVersions: {
        where: { effectiveFrom: { lte: this.clock.now() } },
        orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
        take: 1,
      },
    } satisfies Prisma.ProviderRouteInclude;
  }
}

/** A real model name must not be answered by a demo provider, nor the other way round. */
const fitsProvider = (
  model: Pick<AiModel, 'id' | 'demo'>,
  provider: Pick<GatewayProvider, 'kind' | 'options'>,
): boolean =>
  model.demo === isDemoProvider(provider) &&
  model.id.startsWith(SYNTHETIC_MODEL_PREFIX) === isSyntheticSupply(provider);

const demoFixture = (): AppError =>
  AppError.conflict(
    'DEMO_FIXTURE',
    'Demo models and the local demo provider only work with each other.',
  );

function toOverrides(disabled: (keyof ModelCapabilities)[]): Record<string, false> {
  return Object.fromEntries(disabled.map((name) => [name, false]));
}

/** A JSON column needs its own null. */
function modelData<T extends { media?: UpdateModel['media'] }>({ media, ...fields }: T) {
  return {
    ...defined(fields),
    ...(media === undefined ? {} : { media: media === null ? Prisma.DbNull : defined(media) }),
  };
}

function toModelDto(model: ModelRow): AdminModelDto {
  return {
    id: model.id,
    displayName: model.displayName,
    kind: model.kind,
    capabilities: capabilitiesSchema.parse(model.capabilities),
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    media: mediaOf(model),
    enabled: model.enabled,
    demo: model.demo,
    routes: model.routes.map(toRouteDto),
    updatedAt: model.updatedAt.toISOString(),
  };
}

function toRouteDto(route: RouteRow): AdminRouteDto {
  const overrides = overridesSchema.parse(route.capabilityOverrides);
  const [cost] = route.costVersions;
  return {
    id: route.id,
    modelId: route.modelId,
    providerId: route.providerId,
    providerName: route.provider.name,
    upstreamModel: route.upstreamModel,
    enabled: route.enabled,
    priority: route.priority,
    disabledCapabilities: (Object.keys(overrides) as (keyof ModelCapabilities)[]).filter(
      (name) => overrides[name] === false,
    ),
    contextWindow: route.contextWindow,
    maxConcurrency: route.maxConcurrency,
    firstContentTimeoutMs: route.firstContentTimeoutMs,
    idleTimeoutMs: route.idleTimeoutMs,
    totalTimeoutMs: route.totalTimeoutMs,
    options: route.options as Record<string, unknown>,
    currentCost: cost ? toCostDto(cost, true) : null,
  };
}

function toCostDto(cost: RouteCostVersion, current: boolean): RouteCostDto {
  return {
    id: cost.id,
    routeId: cost.routeId,
    supplierPrices: toPricesDto(supplierPricesOf(cost)),
    procurementFeeBps: cost.feeBps,
    landedCosts: toPricesDto(toUnitCosts(cost)),
    effectiveFrom: cost.effectiveFrom.toISOString(),
    source: cost.source,
    current,
    createdAt: cost.createdAt.toISOString(),
  };
}
