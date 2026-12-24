import { Inject, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import type { Env } from '@muxai/config';
import {
  ACCESS_PORT,
  AppError,
  CLOCK,
  isCapacitySupplyType,
  mediaSupportSchema,
  PRICING_PORT,
  PROVIDER_KINDS,
  SUPPLY_TYPES,
} from '@muxai/contracts';
import type {
  AccessPort,
  Clock,
  ModelCapabilities,
  MediaSupport,
  ModelDescriptor,
  PricingPort,
  Principal,
  ProviderCredentialPort,
  RouteCost,
  RouteCostPort,
  SupplySourceRef,
  UnitPrices,
} from '@muxai/contracts';
import type {
  AiModel,
  GatewayProvider,
  Prisma,
  ProviderRoute,
  RouteCostVersion,
} from '@muxai/database';
import {
  findProfile,
  isInteractivePlanAddress,
  isInteractivePlanKey,
  profileRefOf,
  type AdapterRegistry,
  type RouteCandidate,
} from '@muxai/gateway';
import { PrismaService } from '../../common/prisma.service.ts';
import { defined } from './admin/support.ts';
import { ENV } from '../../common/tokens.ts';
import { ADAPTERS } from './adapters.provider.ts';
import type { CredentialVault } from './credential-vault.ts';
import { DemoCatalogService } from './demo-catalog.service.ts';
import { effectiveOptions, hasRequiredCredentials, isContractedKind } from './provider-kinds.ts';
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
const supplyTypeSchema = z.enum(SUPPLY_TYPES);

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

type RouteRow = ProviderRoute & { provider: GatewayProvider };
type ModelRow = AiModel & { routes: RouteRow[] };

const MAX_REMEMBERED = 1_000;

@Injectable()
export class CatalogService implements RouteCostPort, ProviderCredentialPort {
  private readonly logger = new Logger('Catalog');
  /** Rows by model, with the stamp they were loaded under. Used only while the stamp is the same. */
  private readonly remembered = new Map<string, { stamp: string; row: Promise<ModelRow | null> }>();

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
    const model = await this.currentModel(modelId);
    if (!model) return null;
    const costs = await this.currentCosts(model.routes);
    // Built for each request from the stored rows: keys are not kept in the clear between requests.
    const capabilities = capabilitiesSchema.parse(model.capabilities);
    return {
      id: model.id,
      kind: model.kind,
      capabilities,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      media: mediaOf(model),
      routes: model.routes.map((route) =>
        toCandidate(
          route,
          costs.get(route.id),
          model,
          capabilities,
          this.credentialsOf(route.provider),
        ),
      ),
    };
  }

  /**
   * The rows as they are now. One query asks the database for the row versions of the model, its
   * routes and their providers; the rows are read again when any of them differs, whoever wrote it.
   */
  private async currentModel(modelId: string): Promise<ModelRow | null> {
    // xmin and ctid change with every write of a row, also one that no program of ours made.
    const [found] = await this.prisma.client.$queryRaw<{ stamp: string }[]>`
      SELECT concat_ws(',', m.xmin, m.ctid, (
               SELECT string_agg(concat_ws(':', r.id, r.xmin, r.ctid, p.xmin, p.ctid), ',' ORDER BY r.id)
                 FROM provider_routes r JOIN gateway_providers p ON p.id = r.provider_id
                WHERE r.model_id = m.id)) AS stamp
        FROM ai_models m WHERE m.id = ${modelId}`;
    if (!found) return null;
    const { stamp } = found;
    const known = this.remembered.get(modelId);
    if (known?.stamp === stamp) return known.row;
    // Read after the stamp: an edit in between is loaded now and seen as a difference next time.
    const row = this.readModel(modelId);
    if (this.remembered.size >= MAX_REMEMBERED) this.remembered.clear();
    this.remembered.set(modelId, { stamp, row });
    row.catch(() => {
      if (this.remembered.get(modelId)?.row === row) this.remembered.delete(modelId);
    });
    return row;
  }

  private readModel(modelId: string): Promise<ModelRow | null> {
    return this.prisma.client.aiModel.findFirst({
      where: { id: modelId, enabled: true, ...this.modeFilter() },
      include: { routes: { include: { provider: true } } },
    });
  }

  /** The version in force of each metered route; fixed-price capacity has a rate per account. */
  private async currentCosts(routes: RouteRow[]): Promise<ReadonlyMap<string, RouteCostVersion>> {
    const metered = routes.filter(({ provider }) => !isCapacityProvider(provider));
    if (metered.length === 0) return new Map();
    const versions = await this.prisma.client.routeCostVersion.findMany({
      where: {
        routeId: { in: metered.map(({ id }) => id) },
        effectiveFrom: { lte: this.clock.now() },
      },
      distinct: ['routeId'],
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    });
    return new Map(versions.map((version) => [version.routeId, version]));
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

  /** Models that fixed-price capacity may serve, by ID, with the providers of their routes. */
  async capacityModels(): Promise<{ modelId: string; providerIds: string[] }[]> {
    const supplyType = { in: SUPPLY_TYPES.filter((type) => isCapacitySupplyType(type)) };
    const models = await this.prisma.client.aiModel.findMany({
      where: { enabled: true, ...this.modeFilter() },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        routes: {
          where: { enabled: true, provider: { enabled: true, supplyType } },
          select: { providerId: true },
        },
      },
    });
    return models
      .filter(({ routes }) => routes.length > 0)
      .map(({ id, routes }) => ({
        modelId: id,
        providerIds: [...new Set(routes.map(({ providerId }) => providerId))],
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
        provider: { select: { id: true, supplyType: true } },
        costVersions: {
          where: { effectiveFrom: { lte: this.clock.now() } },
          orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
          take: 1,
        },
      },
    });
    return routes.map(({ id, modelId, provider, costVersions: [cost] }) => ({
      routeId: id,
      modelId,
      providerId: provider.id,
      // Fixed-price capacity has a planning rate per account instead of a cost per route.
      landedUnitCosts: cost && !isCapacityProvider(provider) ? toUnitCosts(cost) : null,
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

  /**
   * Whether one of these values is a stored key under Providers (contracts 0.3.9). Every value is
   * compared on its own, whatever its field is called. What cannot be opened cannot be ruled out.
   */
  async credentialInProviders(
    credentials: Readonly<Record<string, string>>,
    { transaction }: { transaction?: unknown } = {},
  ): Promise<boolean> {
    const wanted = new Set(Object.values(credentials).map(comparableSecret));
    wanted.delete('');
    if (wanted.size === 0) return false;
    const db = (transaction ?? this.prisma.client) as Prisma.TransactionClient;
    const providers = await db.gatewayProvider.findMany({
      where: { encryptedCredentials: { not: null } },
    });
    let unreadable = false;
    for (const provider of providers) {
      const stored = this.credentialsOf(provider);
      if (!stored) unreadable = true;
      else if (Object.values(stored).some((value) => wanted.has(comparableSecret(value))))
        return true;
    }
    if (unreadable)
      throw new AppError(
        503,
        'PROVIDER_CREDENTIALS_UNREADABLE',
        'The stored key of a provider cannot be read, so it cannot be ruled out that this is the same key. Enter or remove that key under Providers first.',
      );
    return false;
  }

  private modeFilter(): { demo?: false } {
    return this.env.MUXAI_MODE === 'live' ? { demo: false } : {};
  }
}

/** Capacity bought for a fixed price: routes only through supply accounts, never directly. */
export function isCapacityProvider(provider: Pick<GatewayProvider, 'supplyType'>): boolean {
  const type = supplyTypeSchema.safeParse(provider.supplyType);
  return type.success && isCapacitySupplyType(type.data);
}

/** Two copies of a service account's key file are the same key, however they are written. */
function comparableSecret(value: string): string {
  try {
    const { private_key: key } = JSON.parse(value) as { private_key?: unknown };
    if (typeof key === 'string' && key.trim() !== '') return key.replaceAll(/\s/g, '');
  } catch {
    // Not a key file.
  }
  return value.trim();
}

/** A key of a plan that its seller limits to interactive use, in any field. */
export const holdsPlanKey = (
  provider: Pick<GatewayProvider, 'kind' | 'baseUrl'>,
  credentials: Readonly<Record<string, string>> | null,
): boolean =>
  Object.values(credentials ?? {}).some((value) => isInteractivePlanKey(provider, value));

/** Built-in supply that no supplier stands behind. */
export const isDemoProvider = (provider: Pick<GatewayProvider, 'kind' | 'options'>): boolean =>
  provider.kind === 'demo' || isSyntheticSupply(provider);

/** The local synthetic supplier, in either of its modes. */
export function isSyntheticSupply({
  kind,
  options,
}: Pick<GatewayProvider, 'kind' | 'options'>): boolean {
  if (!isContractedKind(kind)) return kind === 'synthetic_subscription';
  const ref = profileRefOf(objectSchema.catch({}).parse(options));
  return ref !== null && findProfile(ref, 'demo')?.channel === 'SYNTHETIC';
}

/** `undefined` = plain metered supply without an agreement, exactly as in Phase 1. */
function sourceOf(route: RouteRow): SupplySourceRef | undefined {
  const { provider } = route;
  const type = supplyTypeSchema.safeParse(provider.supplyType);
  if (!type.success) return undefined; // the route is disabled below
  const capacity = isCapacitySupplyType(type.data);
  if (!capacity && provider.supplyAgreementId === null) return undefined;
  return {
    routeId: route.id,
    providerId: provider.id,
    accountId: null,
    poolId: null,
    agreementId: capacity ? null : provider.supplyAgreementId,
    supplyType: type.data,
    costBasis: capacity ? 'FIXED_CAPACITY' : 'METERED',
  };
}

function toCandidate(
  route: RouteRow,
  cost: RouteCostVersion | undefined,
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
  const source = sourceOf(route);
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
    configured:
      hasRequiredCredentials(route.provider.kind, options, credentials) &&
      !holdsPlanKey(route.provider, credentials),
    options,
    priority: route.priority,
    enabled:
      route.enabled &&
      route.provider.enabled &&
      // Refused when it is entered; a row from before that rule does not serve either.
      !isInteractivePlanAddress(route.provider.baseUrl) &&
      kind.success &&
      supplyTypeSchema.safeParse(route.provider.supplyType).success,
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
    ...(source ? { source } : {}),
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

export function parseUnitPrices(stored: unknown): UnitPrices {
  const {
    input = '0',
    cachedInput = '0',
    cacheWrite = '0',
    output = '0',
    ...optional
  } = storedPricesSchema.parse(stored);
  return {
    input: BigInt(input),
    cachedInput: BigInt(cachedInput),
    cacheWrite: BigInt(cacheWrite),
    output: BigInt(output),
    ...Object.fromEntries(Object.entries(optional).map(([key, value]) => [key, BigInt(value)])),
  };
}

/** Stored as decimal nUSD strings. Absent = no separate record: the landed cost is the price. */
export function supplierPricesOf(cost: RouteCostVersion): UnitPrices {
  return cost.supplierPrices === null ? toUnitCosts(cost) : parseUnitPrices(cost.supplierPrices);
}
