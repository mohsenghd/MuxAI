// The routing policies in force, as the router reads them. They are edited in supply/routing.
import { Injectable } from '@nestjs/common';
import { HYBRID_POLICIES, ROUTING_STRATEGIES, routingPolicyConfigSchema } from '@muxai/contracts';
import type { HybridPolicy, RoutingPolicyConfig, RoutingStrategy } from '@muxai/contracts';
import { DEFAULT_HYBRID_POLICY, DEFAULT_STRATEGY } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ConfigVersionService } from '../state/config-version.service.ts';

const CACHE_MS = 5_000;

export interface PolicyInForce<S extends string> {
  /** `null` = the default, no policy is active. */
  policyId: string | null;
  version: number | null;
  strategy: S;
  config: RoutingPolicyConfig;
}
export type PoolPolicy = PolicyInForce<RoutingStrategy>;
export type ModelPolicy = PolicyInForce<HybridPolicy>;

export interface PolicyBook {
  pool(poolId: string): PoolPolicy;
  model(modelId: string): ModelPolicy;
}

const byDefault = <S extends string>(strategy: S): PolicyInForce<S> => ({
  policyId: null,
  version: null,
  strategy,
  config: {},
});

interface StoredPolicy {
  id: string;
  scope: 'POOL' | 'MODEL';
  scopeId: string;
  version: number;
  strategy: string;
  config: unknown;
}

function inForce<S extends string>(row: StoredPolicy, known: readonly S[]): PolicyInForce<S> {
  const strategy = known.find((name) => name === row.strategy);
  // Routing by something else than what the operator chose would be worse than not routing.
  if (!strategy) throw new Error(`routing policy ${row.id}: unknown strategy ${row.strategy}`);
  return {
    policyId: row.id,
    version: row.version,
    strategy,
    config: routingPolicyConfigSchema.parse(row.config),
  };
}

/** `draft` stands in for the active policy of its scope: that is how a preview is made. */
export function policyBook(rows: readonly StoredPolicy[], draft?: StoredPolicy): PolicyBook {
  const pools = new Map<string, PoolPolicy>();
  const models = new Map<string, ModelPolicy>();
  for (const row of draft ? [...rows, draft] : rows) {
    if (row.scope === 'POOL') pools.set(row.scopeId, inForce(row, ROUTING_STRATEGIES));
    else models.set(row.scopeId, inForce(row, HYBRID_POLICIES));
  }
  return {
    pool: (id) => pools.get(id) ?? byDefault(DEFAULT_STRATEGY),
    model: (id) => models.get(id) ?? byDefault(DEFAULT_HYBRID_POLICY),
  };
}

@Injectable()
export class RoutingPoliciesService {
  private cached: { version: string; until: number; book: PolicyBook } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigVersionService,
  ) {}

  /** Throws when the policies cannot be read: then nobody knows what may be used. */
  async active(): Promise<PolicyBook> {
    const version = await this.config.current();
    if (this.cached?.version === version && this.cached.until > performance.now())
      return this.cached.book;
    const book = policyBook(await this.rows());
    this.cached = { version, until: performance.now() + CACHE_MS, book };
    return book;
  }

  /** As if this version were active. */
  async with(draft: StoredPolicy): Promise<PolicyBook> {
    return policyBook(await this.rows(), draft);
  }

  /** After an activation is committed. */
  changed(): Promise<void> {
    this.cached = null;
    return this.config.changed();
  }

  private rows(): Promise<StoredPolicy[]> {
    return this.prisma.client.supplyRoutingPolicy.findMany({ where: { status: 'ACTIVE' } });
  }
}
