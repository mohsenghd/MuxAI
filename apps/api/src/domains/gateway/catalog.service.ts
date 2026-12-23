import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Env } from '@muxai/config';
import { ACCESS_PORT, CLOCK, PRICING_PORT, PROVIDER_KINDS } from '@muxai/contracts';
import type {
  AccessPort,
  Clock,
  ModelCapabilities,
  ModelDescriptor,
  PricingPort,
  Principal,
  UnitPrices,
} from '@muxai/contracts';
import type { AiModel, GatewayProvider, ProviderRoute, RouteCostVersion } from '@muxai/database';
import type { AdapterRegistry, RouteCandidate } from '@muxai/gateway';
import { PrismaService } from '../../common/prisma.service.ts';
import { ENV } from '../../common/tokens.ts';
import { ADAPTERS } from './adapters.provider.ts';
import { DemoCatalogService } from './demo-catalog.service.ts';

const flag = z.boolean().default(false);
const capabilitiesSchema = z.object({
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
const overridesSchema = z.partialRecord(
  z.enum(Object.keys(capabilitiesSchema.shape) as (keyof ModelCapabilities)[]),
  z.boolean(),
);
const objectSchema = z.record(z.string(), z.unknown());
const providerKindSchema = z.enum(PROVIDER_KINDS);

export interface CatalogModel {
  id: string;
  kind: AiModel['kind'];
  capabilities: ModelCapabilities;
  maxOutputTokens: number | null;
  routes: RouteCandidate[];
}
export interface ListedModel extends ModelDescriptor {
  createdAt: Date;
}

type RouteRow = ProviderRoute & { provider: GatewayProvider; costVersions: RouteCostVersion[] };

@Injectable()
export class CatalogService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    @Inject(ACCESS_PORT) private readonly access: AccessPort,
    @Inject(PRICING_PORT) private readonly pricing: PricingPort,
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
      maxOutputTokens: model.maxOutputTokens,
      routes: model.routes.map((route) => toCandidate(route, capabilities)),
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
      capabilities: capabilitiesSchema.parse(model.capabilities),
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      prices: prices.get(model.id) ?? null,
      demo: model.demo,
      createdAt: model.createdAt,
    }));
  }

  private modeFilter(): { demo?: false } {
    return this.env.MUXAI_MODE === 'live' ? { demo: false } : {};
  }
}

function toCandidate(route: RouteRow, model: ModelCapabilities): RouteCandidate {
  const overrides = overridesSchema.parse(route.capabilityOverrides);
  const capabilities = { ...model };
  for (const key of Object.keys(capabilities) as (keyof ModelCapabilities)[]) {
    // An override can only remove a capability; it cannot grant one the model lacks.
    if (overrides[key] === false) capabilities[key] = false;
  }
  const kind = providerKindSchema.safeParse(route.provider.kind);
  const cost = route.costVersions[0];
  return {
    routeId: route.id,
    providerId: route.providerId,
    providerKind: kind.success ? kind.data : 'openai_compatible',
    upstreamModel: route.upstreamModel,
    baseUrl: route.provider.baseUrl,
    // Credential encryption arrives with provider administration (Wave 2). Until then a stored
    // blob cannot be opened, and the adapter answers `provider_not_configured`.
    credentials: {},
    options: {
      ...objectSchema.parse(route.provider.options),
      ...objectSchema.parse(route.options),
    },
    priority: route.priority,
    enabled: route.enabled && route.provider.enabled && kind.success,
    healthy: route.provider.healthStatus !== 'UNHEALTHY',
    capabilities,
    firstContentTimeoutMs: route.firstContentTimeoutMs,
    idleTimeoutMs: route.idleTimeoutMs,
    totalTimeoutMs: route.totalTimeoutMs,
    landedUnitCosts: cost ? toUnitCosts(cost) : null,
    costVersionId: cost?.id ?? null,
  };
}

function toUnitCosts(cost: RouteCostVersion): UnitPrices {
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
