import { Inject, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import type { Env } from '@muxai/config';
import {
  ACCESS_PORT,
  CLOCK,
  mediaSupportSchema,
  PRICING_PORT,
  PROVIDER_KINDS,
} from '@muxai/contracts';
import type {
  AccessPort,
  Clock,
  ModelCapabilities,
  MediaSupport,
  ModelDescriptor,
  PricingPort,
  Principal,
  RouteCost,
  RouteCostPort,
  UnitPrices,
} from '@muxai/contracts';
import type { AiModel, GatewayProvider, ProviderRoute, RouteCostVersion } from '@muxai/database';
import type { AdapterRegistry, RouteCandidate } from '@muxai/gateway';
import { PrismaService } from '../../common/prisma.service.ts';
import { defined } from './admin/support.ts';
import { ENV } from '../../common/tokens.ts';
import { ADAPTERS } from './adapters.provider.ts';
import type { CredentialVault } from './credential-vault.ts';
import { DemoCatalogService } from './demo-catalog.service.ts';
import { effectiveOptions, hasRequiredCredentials } from './provider-kinds.ts';
import { CREDENTIAL_VAULT } from './tokens.ts';

const flag = z.boolean().default(false);
export const capabilitiesSchema = z.object({
  streaming: flag,
  tools: flag,
  structuredOutput: flag,
  vision: flag,
  embeddings: flag,
  image: flag,
  audio: flag,
  video: flag,
});
// No defaults here: an absent key means "same as the model", not "removed".
export const overridesSchema = z.partialRecord(
  z.enum(Object.keys(capabilitiesSchema.shape) as (keyof ModelCapabilities)[]),
  z.boolean(),
);
const objectSchema = z.record(z.string(), z.unknown());
const providerKindSchema = z.enum(PROVIDER_KINDS);

export interface CatalogModel {
  id: string;
  kind: AiModel['kind'];
  capabilities: ModelCapabilities;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  media: MediaSupport | null;
  routes: CatalogRoute[];
}
export interface CatalogRoute extends RouteCandidate {
  /** Required credentials are stored and readable. */
  configured: boolean;
  /** The supplier's own prices, for the supplier balance estimate. */
  supplierPrices: UnitPrices | null;
}
export interface ListedModel extends ModelDescriptor {
  kind: AiModel['kind'];
  createdAt: Date;
}

type RouteRow = ProviderRoute & { provider: GatewayProvider; costVersions: RouteCostVersion[] };

@Injectable()
export class CatalogService implements RouteCostPort {
  private readonly logger = new Logger('Catalog');

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    @Inject(ACCESS_PORT) private readonly access: AccessPort,
    @Inject(PRICING_PORT) private readonly pricing: PricingPort,
    @Inject(CREDENTIAL_VAULT) private readonly vault: CredentialVault,
    private readonly prisma: PrismaService,
    private readonly demoCatalog: DemoCatalogService,
  ) {}

  /** `null` when the model is unknown, disabled, or a demo model in LIVE mode. */
  async findModel(modelId: string): Promise<CatalogModel | null> {
    await this.demoCatalog.ensure();
    const model = await this.prisma.client.aiModel.findFirst({
      where: { id: modelId, enabled: true, ...this.modeFilter() },
      include: {
        routes: {
          include: {
            provider: true,
            costVersions: {
              where: { effectiveFrom: { lte: this.clock.now() } },
              orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
              take: 1,
            },
          },
        },
      },
    });
    if (!model) return null;
    const capabilities = capabilitiesSchema.parse(model.capabilities);
    return {
      id: model.id,
      kind: model.kind,
      capabilities,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      media: mediaOf(model),
      routes: model.routes.map((route) =>
        toCandidate(route, model, capabilities, this.credentialsOf(route.provider)),
      ),
    };
  }

  /**
   * Models this principal may use that currently have at least one enabled route. Contains no
   * supplier, route, cost or margin information.
   */
  async listModels(principal: Principal): Promise<ListedModel[]> {
    await this.demoCatalog.ensure();
    const { allowedModels } = await this.access.getModelAccess(principal);
    const models = await this.prisma.client.aiModel.findMany({
      where: {
        enabled: true,
        ...this.modeFilter(),
        ...(allowedModels ? { id: { in: allowedModels } } : {}),
        routes: {
          some: {
            enabled: true,
            provider: { enabled: true, kind: { in: [...this.adapters.keys()] } },
          },
        },
      },
      orderBy: { id: 'asc' },
    });
    if (models.length === 0) return [];
    const prices = await this.pricing.getCustomerPrices(
      principal,
      models.map((model) => model.id),
    );
    return models.map((model) => ({
      id: model.id,
      displayName: model.displayName,
      kind: model.kind,
      capabilities: capabilitiesSchema.parse(model.capabilities),
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      prices: prices.get(model.id) ?? null,
      demo: model.demo,
      media: mediaOf(model),
      createdAt: model.createdAt,
    }));
  }

  /** For billing's minimum price check. Unhealthy routes count: they come back. */
  async activeRouteCosts(modelIds: string[]): Promise<RouteCost[]> {
    await this.demoCatalog.ensure();
    const routes = await this.prisma.client.providerRoute.findMany({
      where: {
        modelId: { in: modelIds },
        enabled: true,
        model: this.modeFilter(),
        provider: { enabled: true, kind: { in: [...this.adapters.keys()] } },
      },
      orderBy: [{ modelId: 'asc' }, { priority: 'asc' }, { id: 'asc' }],
      include: {
        costVersions: {
          where: { effectiveFrom: { lte: this.clock.now() } },
          orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
          take: 1,
        },
      },
    });
    return routes.map(({ id, modelId, costVersions: [cost] }) => ({
      routeId: id,
      modelId,
      landedUnitCosts: cost ? toUnitCosts(cost) : null,
    }));
  }

  /** `null` when nothing readable is stored. Never logs a value. */
  credentialsOf(provider: GatewayProvider): Record<string, string> | null {
    if (!provider.encryptedCredentials) return null;
    try {
      return this.vault.open(provider.id, provider.encryptedCredentials);
    } catch (error) {
      this.logger.error(
        `provider=${provider.id} ${error instanceof Error ? error.message : 'unreadable credentials'}`,
      );
      return null;
    }
  }

  private modeFilter(): { demo?: false } {
    return this.env.MUXAI_MODE === 'live' ? { demo: false } : {};
  }
}

function toCandidate(
  route: RouteRow,
  model: AiModel,
  modelCapabilities: ModelCapabilities,
  credentials: Record<string, string> | null,
): CatalogRoute {
  const overrides = overridesSchema.parse(route.capabilityOverrides);
  const capabilities = { ...modelCapabilities };
  for (const key of Object.keys(capabilities) as (keyof ModelCapabilities)[]) {
    // An override can only remove a capability; it cannot grant one the model lacks.
    if (overrides[key] === false) capabilities[key] = false;
  }
  const kind = providerKindSchema.safeParse(route.provider.kind);
  const cost = route.costVersions[0];
  const options = effectiveOptions(
    route.provider.kind,
    objectSchema.parse(route.provider.options),
    objectSchema.parse(route.options),
  );
  return {
    routeId: route.id,
    providerId: route.providerId,
    providerKind: kind.success ? kind.data : 'openai_compatible',
    upstreamModel: route.upstreamModel,
    baseUrl: route.provider.baseUrl,
    credentials: credentials ?? {},
    configured: hasRequiredCredentials(route.provider.kind, options, credentials),
    options,
    priority: route.priority,
    enabled: route.enabled && route.provider.enabled && kind.success,
    healthy: route.provider.healthStatus !== 'UNHEALTHY',
    capabilities,
    contextWindow: route.contextWindow ?? model.contextWindow,
    maxConcurrency: route.maxConcurrency,
    firstContentTimeoutMs: route.firstContentTimeoutMs,
    idleTimeoutMs: route.idleTimeoutMs,
    totalTimeoutMs: route.totalTimeoutMs,
    landedUnitCosts: cost ? toUnitCosts(cost) : null,
    costVersionId: cost?.id ?? null,
    supplierPrices: cost ? supplierPricesOf(cost) : null,
  };
}

export function mediaOf(model: AiModel): MediaSupport | null {
  return model.media === null ? null : defined(mediaSupportSchema.parse(model.media));
}

export function toUnitCosts(cost: RouteCostVersion): UnitPrices {
  return {
    input: cost.input,
    cachedInput: cost.cachedInput,
    cacheWrite: cost.cacheWrite,
    output: cost.output,
    ...(cost.perImage === null ? {} : { perImage: cost.perImage }),
    ...(cost.perAudioSecond === null ? {} : { perAudioSecond: cost.perAudioSecond }),
    ...(cost.perVideoSecond === null ? {} : { perVideoSecond: cost.perVideoSecond }),
    ...(cost.perRequest === null ? {} : { perRequest: cost.perRequest }),
  };
}

const storedPricesSchema = z.record(z.string(), z.string().regex(/^\d+$/));

/** Stored as decimal nUSD strings. Absent = no separate record: the landed cost is the price. */
export function supplierPricesOf(cost: RouteCostVersion): UnitPrices {
  if (cost.supplierPrices === null) return toUnitCosts(cost);
  const {
    input = '0',
    cachedInput = '0',
    cacheWrite = '0',
    output = '0',
    ...optional
  } = storedPricesSchema.parse(cost.supplierPrices);
  return {
    input: BigInt(input),
    cachedInput: BigInt(cachedInput),
    cacheWrite: BigInt(cacheWrite),
    output: BigInt(output),
    ...Object.fromEntries(Object.entries(optional).map(([key, value]) => [key, BigInt(value)])),
  };
}
