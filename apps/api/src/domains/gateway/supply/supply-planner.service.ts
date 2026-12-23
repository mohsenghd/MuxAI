// The order in which the sources of a model are tried. Requests, the simulator and the preview of a
// policy all go through here; `dry` changes nothing but the cursor, which is then only read.
import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type {
  AppliedPolicyDto,
  AppliedPoolPolicyDto,
  AvailabilityView,
  CapacityEstimate,
  Clock,
  RouteRefusalReason,
  RoutingCandidateDto,
  UnitPrices,
  UsageEstimate,
} from '@muxai/contracts';
import {
  compositeScores,
  constraintRejection,
  EMPTY_SNAPSHOT,
  expectedCost,
  groupByPool,
  guardedUnitCosts,
  isDedicatedTo,
  orderHybrid,
  orderPool,
  rankRoutes,
  routeStateKey,
  selectRoutes,
  type AdapterRegistry,
  type CapabilityName,
  type HybridSource,
  type MemberFacts,
  type PoolGroup,
  type RouteCandidate,
  type RouteSnapshot,
  type StrategyOptions,
  type SupplyRejection,
} from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import { ADAPTERS } from '../adapters.provider.ts';
import type { CatalogRoute } from '../catalog.service.ts';
import { RoutingSettingsService } from '../routing-settings.service.ts';
import { GatewayRedis } from '../state/gateway-redis.ts';
import { RouteStateService } from '../state/route-state.service.ts';
import { capacityEstimate } from './capacity-estimate.ts';
import type { ModelPolicy, PolicyInForce } from './routing-policies.service.ts';
import { SupplyPorts } from './supply-ports.service.ts';
import type { ExpandedRoutes } from './supply-sources.service.ts';

const CURSOR_TTL_MS = 7 * 24 * 3_600_000;
const MAX_LOCAL_CURSORS = 1_000;

const NEXT = `
local value = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return value
`;

/** Strategies that compare quota or load; for the others the engine is not asked. */
const MEASURES_CAPACITY: readonly string[] = [
  'LEAST_UTILIZATION',
  'LEAST_ACTIVE',
  'CAPACITY_AWARE',
  'SMART_COMPOSITE',
  'BALANCED',
];

export interface PlanInput {
  expanded: ExpandedRoutes;
  required: CapabilityName[];
  contextTokens: number;
  estimate: UsageEstimate;
  /** The platform's margin guard; `null` = none, or not known yet. */
  maxLandedUnitCosts: UnitPrices | null;
  /** What the customer pays; `null` = not known yet, then a policy's margin is not checked. */
  unitPrices: UnitPrices | null;
}

export interface Verdict {
  route: CatalogRoute;
  reason: RouteRefusalReason | null;
  clause: NonNullable<SupplyRejection['clause']> | null;
}

export interface PlannedPool {
  group: PoolGroup;
  strategy: ReturnType<ExpandedRoutes['policies']['pool']>['strategy'];
  options: StrategyOptions;
}

export interface RoutePlan {
  /** Eligible, in the order they are to be tried. */
  routes: CatalogRoute[];
  /** Every source: the usable ones in order, then the others. */
  candidates: RoutingCandidateDto[];
  /** The entry of a source, for what turns out while the request runs. */
  candidateOf: ReadonlyMap<RouteCandidate, RoutingCandidateDto>;
  facts: ReadonlyMap<RouteCandidate, MemberFacts>;
  pools: PlannedPool[];
  modelPolicy: AppliedPolicyDto;
  poolPolicies: AppliedPoolPolicyDto[];
}

@Injectable()
export class SupplyPlannerService {
  private readonly logger = new Logger('SupplyPlanner');
  private readonly local = new Map<string, number>();

  constructor(
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly ports: SupplyPorts,
    private readonly redis: GatewayRedis,
    private readonly state: RouteStateService,
    private readonly weights: RoutingSettingsService,
  ) {}

  /** Eligibility alone, one verdict per source. Nothing is measured or counted. */
  verdicts(input: PlanInput): Verdict[] {
    const { routes, criteria } = input.expanded;
    return routes.map((route) => {
      const { rejected } = selectRoutes([route], {
        adapters: this.adapters,
        required: input.required,
        maxLandedUnitCosts: input.maxLandedUnitCosts,
        contextTokens: input.contextTokens,
        supply: criteria,
      });
      const [refusal] = rejected;
      if (refusal) return { route, reason: refusal.reason, clause: refusal.clause ?? null };
      return { route, reason: route.configured ? null : 'not_configured', clause: null };
    });
  }

  async plan(input: PlanInput, { dry = false } = {}): Promise<RoutePlan> {
    const { policies, criteria } = input.expanded;
    const modelPolicy = policies.model(criteria.modelId);
    const verdicts = this.verdicts(input);
    let usable = verdicts.filter(({ reason }) => reason === null);
    const snapshots = await this.state.snapshot(usable.map(({ route }) => routeStateKey(route)));
    const capacity = await this.capacityOf(input, usable, modelPolicy, dry);
    const facts = new Map<RouteCandidate, MemberFacts>();
    for (const { route } of usable)
      facts.set(
        route,
        factsOf(
          route,
          input,
          snapshots.get(routeStateKey(route)) ?? EMPTY_SNAPSHOT,
          capacity.get(route.source?.accountId ?? ''),
        ),
      );
    const sourceOf = (route: RouteCandidate): HybridSource<CatalogRoute> => ({
      route: route as CatalogRoute, // every candidate comes from `verdicts`
      facts: facts.get(route) as MemberFacts,
    });

    for (const verdict of usable) {
      const pool = poolIdOf(verdict.route);
      for (const { config } of [modelPolicy, ...(pool ? [policies.pool(pool)] : [])]) {
        verdict.reason ??= constraintRejection(
          sourceOf(verdict.route),
          config.constraints ?? {},
          input.unitPrices,
        );
      }
    }
    usable = usable.filter(({ reason }) => reason === null);

    const now = this.clock.now().getTime();
    const fixed = usable.filter(({ route }) => isFixed(route)).map(({ route }) => route);
    const metered = usable.filter(({ route }) => !isFixed(route)).map(({ route }) => route);
    const scores = new Map<RouteCandidate, number>();
    const pools: PlannedPool[] = [];
    for (const group of groupByPool(fixed, criteria.workspaceId, (r) => sourceOf(r).facts)) {
      const { strategy, config } = policies.pool(group.poolId);
      const turns = strategy !== 'PRIORITY' && group.members.length > 1;
      const options: StrategyOptions = {
        cursor: turns ? await this.cursor(`${strategy}|${group.cursorKey}`, dry) : 0,
        now,
        ...(config.weights ? { weights: config.weights } : {}),
        ...(config.tolerance === undefined ? {} : { tolerance: config.tolerance }),
      };
      pools.push({ group, strategy, options });
      if (strategy !== 'SMART_COMPOSITE') continue;
      const totals = compositeScores(group.members, options);
      for (const route of group.routes)
        scores.set(route, totals.get(route.source?.accountId ?? '')?.total ?? 100);
    }
    const ordered = orderHybrid(
      modelPolicy.strategy,
      pools.flatMap(({ group, strategy, options }) =>
        orderPool(group, strategy, options).map(sourceOf),
      ),
      rankRoutes(metered, {
        weights: await this.weights.get(),
        snapshots,
        estimate: input.estimate,
        ...(dry ? { random: () => 0 } : {}),
      }).map(sourceOf),
      {
        now,
        dedicatedFirst: input.expanded.dedicatedFirst,
        ...(modelPolicy.config.weights ? { weights: modelPolicy.config.weights } : {}),
        ...(modelPolicy.config.tolerance === undefined
          ? {}
          : { tolerance: modelPolicy.config.tolerance }),
        ...(modelPolicy.config.allowFallback === undefined
          ? {}
          : { allowFallback: modelPolicy.config.allowFallback }),
      },
    ).map(({ route }) => route);
    if (modelPolicy.strategy === 'BALANCED') {
      // As orderHybrid scored them: the workspace's own capacity goes ahead without a score.
      const scored = ordered.filter(
        (route) => !(input.expanded.dedicatedFirst && sourceOf(route).facts.dedicated),
      );
      const members = scored.map((route, i) => ({
        id: String(i),
        weight: 1,
        priority: 0,
        facts: sourceOf(route).facts,
      }));
      const weights = modelPolicy.config.weights;
      const totals = compositeScores(members, { now, ...(weights ? { weights } : {}) });
      scored.forEach((route, i) => scores.set(route, totals.get(String(i))?.total ?? 100));
    }

    const candidateOf = new Map<RouteCandidate, RoutingCandidateDto>();
    ordered.forEach((route, i) =>
      candidateOf.set(route, candidate({ route, reason: null, clause: null }, i + 1, scores)),
    );
    for (const verdict of verdicts) {
      if (!candidateOf.has(verdict.route))
        candidateOf.set(verdict.route, candidate(verdict, null, scores));
    }
    return {
      routes: ordered,
      candidates: [...candidateOf.values()],
      candidateOf,
      facts,
      pools,
      ...appliedPolicies(input.expanded),
    };
  }

  /** What the engine says about the accounts, if anything compares it. A prediction always does. */
  private async capacityOf(
    { expanded }: PlanInput,
    usable: readonly Verdict[],
    modelPolicy: ModelPolicy,
    always: boolean,
  ): Promise<ReadonlyMap<string, AvailabilityView>> {
    const accounts = new Set<string>();
    for (const { route } of usable) {
      const accountId = route.source?.accountId;
      const poolId = poolIdOf(route);
      if (!accountId || !poolId) continue;
      const { strategy, config } = expanded.policies.pool(poolId);
      if (
        always ||
        MEASURES_CAPACITY.includes(strategy) ||
        MEASURES_CAPACITY.includes(modelPolicy.strategy) ||
        config.constraints?.capacityReserveBps
      )
        accounts.add(accountId);
    }
    if (accounts.size === 0) return new Map();
    const { modelId, at } = expanded.criteria;
    try {
      return (await this.ports.capacity?.availability([...accounts], { modelId, at })) ?? new Map();
    } catch (error) {
      // Unknown figures rank last; `reserve` still decides about every single attempt.
      this.logger.error(`capacity not readable: ${describeError(error)}`);
      return new Map();
    }
  }

  /** 0, 1, 2, ... shared by all processes; while Redis is down each process counts for itself. */
  private async cursor(cursorKey: string, dry: boolean): Promise<number> {
    const key = `gw:rr:${createHash('sha256').update(cursorKey).digest('hex').slice(0, 32)}`;
    try {
      if (dry) return Number((await this.redis.run(PEEK, [key], [])) ?? 0);
      return Number(await this.redis.run(NEXT, [key], [CURSOR_TTL_MS])) - 1;
    } catch {
      const value = this.local.get(key) ?? 0;
      if (dry) return value;
      if (this.local.size >= MAX_LOCAL_CURSORS) this.local.clear();
      this.local.set(key, value + 1);
      return value;
    }
  }
}

const PEEK = "return redis.call('GET', KEYS[1]) or 0";

const isFixed = (route: RouteCandidate): boolean => route.source?.costBasis === 'FIXED_CAPACITY';
const poolIdOf = (route: RouteCandidate): string | null => route.source?.poolId ?? null;

/** The policies that decided about these sources, also when none of them was usable. */
export function appliedPolicies({
  routes,
  policies,
  criteria,
}: ExpandedRoutes): Pick<RoutePlan, 'modelPolicy' | 'poolPolicies'> {
  const applied = ({ policyId, version, strategy }: PolicyInForce<string>): AppliedPolicyDto => ({
    policyId,
    version,
    strategy,
  });
  const poolIds = new Set(routes.flatMap((route) => poolIdOf(route) ?? []));
  return {
    modelPolicy: applied(policies.model(criteria.modelId)),
    poolPolicies: [...poolIds].map((poolId) => ({ poolId, ...applied(policies.pool(poolId)) })),
  };
}

export function candidate(
  { route, reason, clause }: Verdict,
  rank: number | null,
  scores?: ReadonlyMap<RouteCandidate, number>,
): RoutingCandidateDto {
  const score = scores?.get(route);
  return {
    routeId: route.routeId,
    providerId: route.providerId,
    accountId: route.source?.accountId ?? null,
    poolId: poolIdOf(route),
    supplyType: route.source?.supplyType ?? 'DIRECT_METERED',
    eligible: rank !== null,
    reason: rank === null ? (reason ?? 'policy_excluded') : null,
    clause,
    rank,
    score: score === undefined ? null : Math.round(score * 10) / 10,
    skipped: null,
  };
}

function factsOf(
  route: CatalogRoute,
  { expanded: { criteria }, estimate }: PlanInput,
  snapshot: RouteSnapshot,
  capacity: AvailabilityView | undefined,
): MemberFacts {
  const costs = guardedUnitCosts(route);
  const view = route.supply && route.supply !== 'unavailable' ? route.supply.view : null;
  const common = {
    cost: costs && expectedCost(costs, estimate),
    latencyMs: snapshot.latencyMs,
    samples: snapshot.samples,
    failures: snapshot.failures,
  };
  if (!isFixed(route) || !view) {
    const { inFlight } = snapshot;
    return {
      ...common,
      inFlight,
      // Metered supply has no quota to use up; what limits it is its concurrency.
      utilizationBps: route.maxConcurrency
        ? Math.min(10_000, Math.round((inFlight * 10_000) / route.maxConcurrency))
        : 0,
      remainingRequests: null,
      requestBps: 0,
      termEndsAt: null,
      dedicated: false,
    };
  }
  const termEndsAt = Date.parse(view.termEndsAt ?? '');
  return {
    ...common,
    inFlight: Math.max(snapshot.inFlight, capacity?.inFlight ?? 0),
    ...quotaFacts(capacity, capacityEstimate(estimate)),
    termEndsAt: Number.isNaN(termEndsAt) ? null : termEndsAt,
    dedicated: isDedicatedTo(view, criteria.workspaceId),
  };
}

type QuotaFacts = Pick<MemberFacts, 'utilizationBps' | 'remainingRequests' | 'requestBps'>;

function quotaFacts(view: AvailabilityView | undefined, estimate: CapacityEstimate): QuotaFacts {
  const facts: QuotaFacts = { utilizationBps: null, remainingRequests: null, requestBps: 0 };
  if (!view) return facts;
  facts.utilizationBps = view.tightest?.utilizationBps ?? null;
  for (const window of view.windows) {
    const demand = demandOf(window.unit, estimate);
    // Credits and the supplier's own units: only the engine knows how a request converts.
    if (!demand) continue;
    const fits = Number(window.available / demand);
    facts.remainingRequests = Math.min(facts.remainingRequests ?? Infinity, fits);
    if (window.usableAllowance > 0n) {
      const share = Number((demand * 10_000n) / window.usableAllowance);
      facts.requestBps = Math.max(facts.requestBps, share);
    }
  }
  // Held, stale, at its concurrency limit: whatever the figures say, nothing fits now.
  if (!view.admits) facts.remainingRequests = 0;
  return facts;
}

function demandOf(
  unit: AvailabilityView['windows'][number]['unit'],
  estimate: CapacityEstimate,
): bigint {
  switch (unit) {
    case 'REQUESTS':
      return BigInt(estimate.requests);
    case 'TOKENS_TOTAL':
      return BigInt(estimate.inputTokens + estimate.maxOutputTokens);
    case 'TOKENS_INPUT':
      return BigInt(estimate.inputTokens);
    case 'TOKENS_OUTPUT':
      return BigInt(estimate.maxOutputTokens);
    case 'IMAGES':
      return BigInt(estimate.images ?? 0);
    case 'AUDIO_MS':
      return BigInt(estimate.audioMs ?? 0);
    case 'VIDEO_MS':
      return BigInt(estimate.videoMs ?? 0);
    case 'INFERENCE_UNITS':
    case 'CREDITS':
    case 'CUSTOM':
      return 0n;
  }
}
