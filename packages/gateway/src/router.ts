// Route eligibility and execution: margin guard, admission through the shared route state, bounded
// retries with backoff, and failover before the first content event only.
import { GatewayError, isCapacitySupplyType } from '@muxai/contracts';
import type {
  CapacityReserveInput,
  AgreementClause,
  CanonicalChatRequest,
  CanonicalEmbeddingRequest,
  CanonicalMediaRequest,
  CanonicalMediaResult,
  CanonicalStreamEvent,
  FinishReason,
  NormalizedUsage,
  ModelCapabilities,
  ProviderAdapter,
  ProviderKind,
  RouteAttempt,
  SupplyFailureClass,
  SupplySourceRef,
  UnitPrices,
  UpstreamContext,
} from '@muxai/contracts';
import { toCustomerError, toUpstreamError, UpstreamError } from './errors.ts';
import { missingCapability } from './requirements.ts';
import type { CapabilityName } from './requirements.ts';
import { MemoryRouteStateStore } from './route-state.ts';
import type { RouteLease, RouteOutcome, RouteStateStore } from './route-state.ts';
import { withoutSecrets } from './secrets.ts';
import { supplyRejection } from './supply/eligibility.ts';
import type { AttachedSupply, SupplyCriteria, SupplyRejection } from './supply/eligibility.ts';
import {
  admitSource,
  overageOf,
  RefusedScopes,
  refusedUsage,
  settleCapacity,
  SHORTAGES,
} from './supply/execution.ts';
import type { CapacitySource, SupplyExecution } from './supply/execution.ts';
import { classifyAttemptFailure } from './supply/supply-adapter.ts';

export interface RouteCandidate {
  routeId: string;
  providerId: string;
  providerKind: ProviderKind;
  upstreamModel: string;
  baseUrl: string;
  credentials: Record<string, string>;
  options: Record<string, unknown>;
  /** Lower number is preferred between routes of near-equal score. */
  priority: number;
  /** Route and provider are both enabled. */
  enabled: boolean;
  healthy: boolean;
  capabilities: ModelCapabilities;
  /** `null` = unknown, not checked. */
  contextWindow: number | null;
  /** `null` = unlimited. */
  maxConcurrency: number | null;
  /** Longest wait for the first content event. */
  firstContentTimeoutMs: number;
  /** Longest silence between events once content has started. */
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  landedUnitCosts: UnitPrices | null;
  costVersionId: string | null;
  /** What the request is dispatched to. Absent = metered provider-level supply (Phase 1). */
  source?: SupplySourceRef;
  /** Agreement and inventory facts; required for capacity types, optional for metered supply. */
  supply?: AttachedSupply;
  /**
   * Planning rate of a FIXED_CAPACITY source; `null` = unknown, never routes. `landedUnitCosts`
   * then holds only the incremental fees per unit.
   */
  planningUnitCosts?: UnitPrices | null;
  costRateId?: string | null;
  /** Authorized metered use beyond the bundle, at this rate; absent = nothing may overflow. */
  overflow?: CapacityReserveInput['overflow'];
  /** What the pool's policy keeps back on the account from this request; absent = nothing. */
  keepBack?: CapacityReserveInput['keepBack'];
}

/** Breaker, pauses and in-flight count belong to a source: the route, or the route on one account. */
export function routeStateKey(route: Pick<RouteCandidate, 'routeId' | 'source'>): string {
  return route.source?.accountId ? `${route.routeId}:${route.source.accountId}` : route.routeId;
}

function capacitySource(route: RouteCandidate): CapacitySource | null {
  const { source } = route;
  return source && source.accountId !== null && isCapacitySupplyType(source.supplyType)
    ? (source as CapacitySource)
    : null;
}

/** Expected cost per unit, used for ranking: for fixed capacity the planning rate plus the fees. */
export function guardedUnitCosts(route: RouteCandidate): UnitPrices | null {
  if (route.source?.costBasis !== 'FIXED_CAPACITY') return route.landedUnitCosts;
  const { planningUnitCosts: planning, landedUnitCosts: fees } = route;
  if (!planning || !fees) return null;
  return Object.fromEntries(
    UNIT_KEYS.map((key) => [key, (planning[key] ?? 0n) + (fees[key] ?? 0n)]),
  ) as unknown as UnitPrices;
}

/**
 * Cost per unit for the margin guard. A request that may go beyond the bundle can cost the metered
 * rate for any of its units, so every unit is taken at the dearer of the two.
 */
export function marginUnitCosts(route: RouteCandidate): UnitPrices | null {
  const costs = guardedUnitCosts(route);
  const beyond = route.overflow?.unitCosts;
  if (!costs || !beyond) return costs;
  return Object.fromEntries(
    UNIT_KEYS.map((key) => {
      const [inside, outside] = [costs[key] ?? 0n, beyond[key] ?? 0n];
      return [key, inside > outside ? inside : outside];
    }),
  ) as unknown as UnitPrices;
}

export interface MarginRefusal {
  basis: 'BUNDLE' | 'METERED_OVERFLOW' | 'PAY_AS_YOU_GO';
  unit: (typeof UNIT_KEYS)[number];
  planningRate: bigint;
  /** `null` = nothing may go beyond the bundle, or there is no bundle. */
  meteredRate: bigint | null;
  /** `null` = the customer has no price for this unit. */
  limit: bigint | null;
}

/** Which rate breaks the limit, and where; `null` when none does or a cost is unknown. */
export function marginRefusal(route: RouteCandidate, max: UnitPrices): MarginRefusal | null {
  const costs = guardedUnitCosts(route);
  if (!costs) return null;
  const beyond = route.overflow?.unitCosts ?? null;
  const at = (unit: MarginRefusal['unit'], basis: MarginRefusal['basis']): MarginRefusal => ({
    basis,
    unit,
    planningRate: costs[unit] ?? 0n,
    meteredRate: beyond && (beyond[unit] ?? 0n),
    limit: max[unit] ?? null,
  });
  const above = (rates: UnitPrices) =>
    UNIT_KEYS.find((key) => (rates[key] ?? 0n) > (max[key] ?? 0n));
  const inside = above(costs);
  if (inside)
    return at(inside, route.source?.costBasis === 'FIXED_CAPACITY' ? 'BUNDLE' : 'PAY_AS_YOU_GO');
  const outside = beyond && above(beyond);
  return outside ? at(outside, 'METERED_OVERFLOW') : null;
}

export type AdapterRegistry = ReadonlyMap<ProviderKind, ProviderAdapter>;

export type RouteRejection =
  | 'disabled'
  | 'unhealthy'
  | 'no_adapter'
  | 'capability'
  | 'context_window'
  | 'margin'
  | 'cost_unknown'
  | SupplyRejection['reason'];

export interface RouteSelection {
  eligible: RouteCandidate[];
  rejected: {
    routeId: string;
    accountId?: string;
    poolId?: string;
    reason: RouteRejection;
    /** The agreement clause that failed. */
    clause?: AgreementClause;
  }[];
}

export interface SelectionCriteria {
  adapters: AdapterRegistry;
  required: readonly CapabilityName[];
  /** `null` = no guard applies. */
  maxLandedUnitCosts: UnitPrices | null;
  /** Prompt plus requested output. */
  contextTokens?: number;
  /** Without it no capacity-type source is eligible. */
  supply?: SupplyCriteria;
}

export const UNIT_KEYS = [
  'input',
  'cachedInput',
  'cacheWrite',
  'output',
  'perImage',
  'perAudioSecond',
  'perVideoSecond',
  'perRequest',
] as const satisfies readonly (keyof UnitPrices)[];

/**
 * Compares unit costs only. A dimension with a landed cost but no permitted maximum is a breach:
 * the customer has no price for it, so the route cannot be shown to be profitable.
 */
export function withinMarginGuard(landed: UnitPrices, max: UnitPrices): boolean {
  return UNIT_KEYS.every((key) => (landed[key] ?? 0n) <= (max[key] ?? 0n));
}

/** Filters only; order is `rankRoutes`' business. */
export function selectRoutes(
  candidates: readonly RouteCandidate[],
  criteria: SelectionCriteria,
): RouteSelection {
  const eligible: RouteCandidate[] = [];
  const rejected: RouteSelection['rejected'] = [];
  for (const route of candidates) {
    const rejection = rejectionOf(route, criteria);
    if (rejection) {
      rejected.push({
        routeId: route.routeId,
        ...(route.source?.accountId ? { accountId: route.source.accountId } : {}),
        ...(route.source?.poolId ? { poolId: route.source.poolId } : {}),
        ...rejection,
      });
    } else eligible.push(route);
  }
  return { eligible, rejected };
}

const MEDIA_CAPABILITIES = ['image', 'audio', 'video'] as const;

type Rejection = Pick<RouteSelection['rejected'][number], 'reason' | 'clause'>;

function rejectionOf(route: RouteCandidate, criteria: SelectionCriteria): Rejection | null {
  if (!route.enabled) return { reason: 'disabled' };
  // Before anything that could be weighed: whether the source may be used at all.
  const forbidden = supplyRejection(route.source, route.supply, criteria.supply);
  if (forbidden) return forbidden;
  const reason = rejectionReason(route, criteria);
  return reason && { reason };
}

function rejectionReason(
  route: RouteCandidate,
  criteria: SelectionCriteria,
): RouteRejection | null {
  if (!route.healthy) return 'unhealthy';
  const adapter = criteria.adapters.get(route.providerKind);
  if (!adapter || (criteria.required.includes('embeddings') && !adapter.embed)) return 'no_adapter';
  if (MEDIA_CAPABILITIES.some((name) => criteria.required.includes(name)) && !adapter.media) {
    return 'no_adapter';
  }
  if (missingCapability(route.capabilities, criteria.required)) return 'capability';
  if (route.contextWindow !== null && (criteria.contextTokens ?? 0) > route.contextWindow) {
    return 'context_window';
  }
  const costs = marginUnitCosts(route);
  if (criteria.maxLandedUnitCosts) {
    // An unknown cost cannot be shown to respect the minimum margin.
    if (!costs) return 'cost_unknown';
    if (!withinMarginGuard(costs, criteria.maxLandedUnitCosts)) return 'margin';
  }
  if (!costs && route.source?.costBasis === 'FIXED_CAPACITY') return 'cost_unknown';
  return null;
}

// ---------- Execution ----------

/** Internal content event that lets embeddings share the execution path of chat. */
export interface EmbeddingsEvent {
  type: 'embeddings';
  embeddings: number[][];
}
/** The complete result of a media operation, delivered at once. */
export interface MediaEvent {
  type: 'media';
  result: Omit<CanonicalMediaResult, 'usage' | 'charged'>;
}
export type GatewayEvent = CanonicalStreamEvent | EmbeddingsEvent | MediaEvent;

export interface RetryPolicy {
  /** Upper bound on upstream attempts for one request, over all routes. */
  maxAttempts: number;
  /** Upper bound per route. */
  maxAttemptsPerRoute: number;
  /** First pause before trying routes again; doubles each round, with jitter. */
  backoffMs: number;
  /** A route asking for a longer pause than this is not retried within the request. */
  maxWaitMs: number;
}
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  maxAttemptsPerRoute: 2,
  backoffMs: 250,
  maxWaitMs: 5_000,
};

/**
 * `paused`: breaker open or supplier asked to wait. `busy`: concurrency limit of the route.
 * `scope_refused`: the supplier has refused this request within the same scope.
 */
export type SkipReason = 'paused' | 'busy' | 'scope_refused' | 'capacity';

export interface ExecuteOptions {
  /** Eligible routes in the order they should be tried. */
  routes: readonly RouteCandidate[];
  adapters: AdapterRegistry;
  requestId: string;
  signal?: AbortSignal;
  retry?: Partial<RetryPolicy>;
  state?: RouteStateStore;
  /** Without it capacity-type sources are skipped: nothing is dispatched without a reservation. */
  supply?: SupplyExecution;
  /**
   * Awaited right before each call of an adapter, after every other admission step. When it
   * rejects, nothing is sent any more and `events` rejects with the same error.
   */
  beforeDispatch?: () => Promise<void>;
  /** A route was passed over during the request, without an attempt. */
  onSkipped?: (route: RouteCandidate, reason: SkipReason) => void;
  /** Operator diagnostics; receives the sanitized `UpstreamError.detail` and the cause. */
  onAttemptFailed?: (attempt: RouteAttempt, error: UpstreamError) => void;
}

export interface Execution<E extends GatewayEvent> {
  /**
   * `start` (first content is about to follow; no failover from here on), content, optional
   * `usage`, then `finish` — or a single terminal `error`. When the caller's signal aborts, the
   * stream just ends.
   */
  events: AsyncGenerator<E, void, undefined>;
  /** Filled while `events` is consumed; complete once it has ended. */
  attempts: RouteAttempt[];
  /** The candidate behind each attempt. */
  routes: ReadonlyMap<RouteAttempt, RouteCandidate>;
}

/** After the finish reason, how long to wait for a usage report before completing without it. */
export const USAGE_GRACE_MS = 5_000;
/** Pause of a route after an upstream 429 without `Retry-After`. */
const DEFAULT_RATE_LIMIT_PAUSE_MS = 500;

/** How long a cancelled call may take to say what it cost. */
const ABORT_GRACE_MS = 2_000;
/** What the provider bills for the call in progress; `null` = unknown. Must not reject. */
type UsageAfterAbort = () => Promise<NormalizedUsage | null>;
type Open = (adapter: ProviderAdapter, ctx: UpstreamContext) => AsyncIterable<GatewayEvent>;

export function executeChat(
  options: ExecuteOptions & { request: CanonicalChatRequest },
): Execution<CanonicalStreamEvent> {
  // The chat adapters only produce canonical events.
  return execute(options, (adapter, ctx) =>
    adapter.chat(options.request, ctx),
  ) as Execution<CanonicalStreamEvent>;
}

export function executeEmbedding(
  options: ExecuteOptions & { request: CanonicalEmbeddingRequest },
): Execution<GatewayEvent> {
  return execute(options, async function* (adapter, ctx) {
    if (!adapter.embed)
      throw new UpstreamError('capability_unsupported', 'Embeddings are not supported.', {
        reachedProvider: false,
      });
    const { embeddings, usage } = await adapter.embed(options.request, ctx);
    yield { type: 'embeddings', embeddings };
    if (usage.source !== 'unknown') yield { type: 'usage', usage };
    yield { type: 'finish', reason: 'stop' };
  });
}

export function executeMedia(
  options: ExecuteOptions & {
    request: CanonicalMediaRequest;
    onProgress?: (percent: number) => void;
  },
): Execution<GatewayEvent> {
  // Nothing arrives before the finished file, so only the total timeout can apply.
  const routes = options.routes.map((route) => ({
    ...route,
    firstContentTimeoutMs: route.totalTimeoutMs,
  }));
  let known: Promise<NormalizedUsage | null> = Promise.resolve(null);
  const open: Open = async function* (adapter, ctx) {
    if (!adapter.media)
      throw new UpstreamError('capability_unsupported', 'Media generation is not supported.', {
        reachedProvider: false,
      });
    const call = adapter.media(options.request, ctx, options.onProgress);
    known = call.then(
      ({ usage }) => (usage.source === 'unknown' ? null : usage),
      (error: unknown) => (error instanceof UpstreamError ? error.knownUsage : null),
    );
    const { usage, charged: _charged, ...result } = await call;
    yield { type: 'media', result };
    if (usage.source !== 'unknown') yield { type: 'usage', usage };
    yield { type: 'finish', reason: 'stop' };
  };
  return execute({ ...options, routes }, open, () => known);
}

function execute(
  options: ExecuteOptions,
  open: Open,
  usageAfterAbort?: UsageAfterAbort,
): Execution<GatewayEvent> {
  const attempts: RouteAttempt[] = [];
  const routes = new Map<RouteAttempt, RouteCandidate>();
  return { attempts, routes, events: run(options, open, attempts, routes, usageAfterAbort) };
}

async function* run(
  options: ExecuteOptions,
  open: Open,
  attempts: RouteAttempt[],
  attemptRoutes: Map<RouteAttempt, RouteCandidate>,
  usageAfterAbort?: UsageAfterAbort,
): AsyncGenerator<GatewayEvent, void, undefined> {
  const { adapters, signal, supply } = options;
  const policy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  const state = options.state ?? new MemoryRouteStateStore();
  const tries = new Map<string, number>();
  const refused = new RefusedScopes();
  /** Attempts that got as far as the adapter; only these count against the retry policy. */
  let dispatches = 0;
  let lastError: UpstreamError | null = null;
  const reportFailure = async (
    route: RouteCandidate,
    failureClass: SupplyFailureClass,
    failure: UpstreamError | null,
    reservationId: string | null,
  ): Promise<void> => {
    try {
      await supply?.onFailure?.(route, failureClass, failure);
    } catch (error) {
      supply?.onError?.(route, 'record the failure', error, reservationId);
    }
  };
  let queue = [...options.routes];

  for (let round = 0; queue.length > 0; round += 1) {
    const again: { route: RouteCandidate; waitMs: number }[] = [];
    for (const route of queue) {
      if (signal?.aborted) return;
      if (dispatches >= policy.maxAttempts) break;
      const adapter = adapters.get(route.providerKind);
      if (!adapter) continue;
      const source = capacitySource(route);
      // Capacity types run only on an account, with a reservation, and never where the supplier has
      // already refused this request.
      if (route.source && isCapacitySupplyType(route.source.supplyType)) {
        if (!source || !supply) continue;
        if (refused.blocks(route)) {
          options.onSkipped?.(route, 'scope_refused');
          continue;
        }
      }
      const key = routeStateKey(route);
      const lease: RouteLease = {
        routeId: key,
        leaseId: `${options.requestId}:${attempts.length}`,
        maxConcurrency: route.maxConcurrency,
        ttlMs: route.totalTimeoutMs + 10_000,
      };
      const admitted = await state.acquire(lease);
      if (admitted !== 'admitted') {
        const { supply: facts } = route;
        const exhausted =
          facts !== 'unavailable' && facts?.view?.accountState === 'QUOTA_EXHAUSTED';
        // The pause that came with an exhausted quota: name the quota, as the engine would.
        const paused = exhausted ? 'capacity' : 'paused';
        options.onSkipped?.(route, admitted === 'paused' ? paused : 'busy');
        continue;
      }
      if (signal?.aborted) {
        // Nothing was sent, so no attempt is recorded: it would keep the customer's hold.
        await state.release(lease, { kind: 'neutral' });
        return;
      }

      let reservationId: string | null = null;
      let heldCost = 0n;
      let credentials = route.credentials;
      if (source && supply) {
        const sequence = attempts.length;
        const admission = await admitSource(route, source, supply, {
          requestId: options.requestId,
          sequence,
          signal,
        });
        if (admission.kind !== 'admitted') {
          // Nothing was sent: this says nothing about the supplier's reliability.
          await state.release(lease, { kind: 'neutral' });
          if (admission.kind === 'aborted') return;
          if (admission.kind === 'failed') {
            const attempt: RouteAttempt = {
              ...attemptOn(route),
              result: 'error',
              reachedProvider: false,
              capacityReservationId: admission.reservationId,
              failureClass: admission.failureClass,
            };
            delete attempt.overage;
            attempts.push(attempt);
            attemptRoutes.set(attempt, route);
            refused.record(route, admission.failureClass, null);
            if (admission.failureClass === 'INVALID_CONFIGURATION')
              await reportFailure(route, admission.failureClass, null, admission.reservationId);
          }
          continue;
        }
        ({ reservationId, credentials, heldCost } = admission);
      }
      if (options.beforeDispatch) {
        let refusal: { error: unknown } | null = null;
        try {
          await options.beforeDispatch();
        } catch (error) {
          refusal = { error };
        }
        if (refusal || signal?.aborted) {
          await state.release(lease, { kind: 'neutral' });
          if (reservationId !== null && supply) {
            await settleCapacity(route, supply, {
              reservationId,
              reachedProvider: false,
              definitiveError: false,
              usage: null,
            });
          }
          if (refusal) throw refusal.error;
          return;
        }
      }

      const startedAt = performance.now();
      const elapsed = (): number => Math.round(performance.now() - startedAt);
      // Pushed before dispatch and pessimistic by default: if the consumer walks away at any
      // point, the record says "aborted, may have reached the provider".
      const attempt = attemptOn(route, heldCost);
      if (reservationId !== null) attempt.capacityReservationId = reservationId;
      attempts.push(attempt);
      attemptRoutes.set(attempt, route);
      dispatches += 1;
      tries.set(key, (tries.get(key) ?? 0) + 1);

      const controller = new AbortController();
      let outcome: RouteOutcome = { kind: 'neutral' };
      let iterator: AsyncIterator<GatewayEvent> | undefined;
      let contentStarted = false;
      let finish: FinishReason | null = null;
      let failure: UpstreamError | null = null;
      // Our adapters do this themselves; an attempt's credentials end here whatever the adapter.
      const cleared = (error: unknown): UpstreamError =>
        withoutSecrets(toUpstreamError(error), Object.values(credentials));

      try {
        iterator = open(adapter, {
          providerId: route.providerId,
          routeId: route.routeId,
          baseUrl: route.baseUrl,
          upstreamModel: route.upstreamModel,
          credentials,
          options: route.options,
          timeoutMs: route.totalTimeoutMs,
          signal: controller.signal,
          requestId: options.requestId,
        })[Symbol.asyncIterator]();

        for (;;) {
          const remaining = finish
            ? USAGE_GRACE_MS
            : contentStarted
              ? route.idleTimeoutMs
              : route.firstContentTimeoutMs - elapsed();
          const step = await nextEvent(
            iterator,
            Math.min(remaining, route.totalTimeoutMs - elapsed()),
            signal,
          );
          if (step === 'aborted') {
            if (finish === null) {
              if (usageAfterAbort) {
                controller.abort();
                attempt.usage = await withinGrace(usageAfterAbort());
              }
              return;
            }
            break; // the answer is already complete
          }
          if (step === 'timeout') {
            failure = new UpstreamError(
              'upstream_timeout',
              'The model provider did not respond in time.',
              {
                attemptResult: 'timeout',
                detail: contentStarted ? 'silence during the answer' : 'no content in time',
              },
            );
            break;
          }
          if (step.done) break;
          const event = step.value;
          if (event.type === 'error') {
            failure = cleared(event.error);
            break;
          }
          if (event.type === 'usage') {
            attempt.usage = event.usage;
          } else if (event.type === 'finish') {
            if (event.reason === 'error') {
              failure = new UpstreamError(
                'upstream_error',
                'The model provider returned an error.',
              );
              break;
            }
            finish = event.reason;
          } else if (event.type !== 'start' && finish === null && !isEmptyDelta(event)) {
            if (!contentStarted) {
              contentStarted = true;
              attempt.firstByteMs = elapsed();
              yield { type: 'start', routeId: route.routeId };
            }
            yield event;
          }
        }
        if (finish === null) {
          failure ??= new UpstreamError(
            'upstream_error',
            'The model provider ended the response unexpectedly.',
          );
        }
      } catch (error) {
        failure = cleared(error);
      } finally {
        attempt.totalMs = elapsed();
        controller.abort();
        // Not awaited: an adapter that ignores its signal must not block the request.
        void Promise.resolve(iterator?.return?.()).catch(() => undefined);
        // Once the finish reason arrived the answer is complete; losing the trailing usage
        // report is not a failure (the caller estimates and flags it).
        if (finish !== null) {
          failure = null;
          attempt.result = 'success';
          outcome = { kind: 'success', latencyMs: attempt.firstByteMs ?? attempt.totalMs };
        } else if (failure && !signal?.aborted) {
          attempt.result = failure.attemptResult;
          attempt.reachedProvider = failure.reachedProvider;
          outcome = outcomeOf(failure);
        }
        await state.release(lease, outcome);
        if (reservationId !== null && supply) {
          // An answer from the supplier counts even when the caller has left meanwhile.
          const failureClass =
            failure && (!signal?.aborted || failure.answeredStatus !== null)
              ? classifyAttemptFailure(adapter, failure)
              : null;
          if (failureClass) attempt.failureClass = failureClass;
          const definitiveError = !contentStarted && isDefinitive(failure);
          // What was delivered is what was produced only if the supplier ended the answer. When we
          // stopped listening it may have gone on, and the engine books the whole hold.
          const endedBySupplier =
            finish !== null ||
            (contentStarted && failure !== null && !signal?.aborted && !failure.stoppedByUs);
          if (endedBySupplier) attempt.usage ??= supply.countedUsage();
          const settlement = await settleCapacity(route, supply, {
            reservationId,
            reachedProvider: attempt.reachedProvider,
            definitiveError,
            usage: attempt.usage,
            ...(failureClass ? { failure: failureClass } : {}),
            // A signal about parallel requests is not one about a quota window.
            ...(failureClass === 'QUOTA_EXHAUSTED' && failure?.quotaSignal
              ? { quotaSignal: failure.quotaSignal }
              : {}),
          });
          const overage = overageOf(route, settlement, heldCost);
          if (overage) attempt.overage = overage;
          else delete attempt.overage;
          // A customer who left still pays for what it received.
          if (contentStarted && !failureClass) attempt.usage ??= supply.countedUsage();
          if (definitiveError && attempt.reachedProvider)
            attempt.usage ??= refusedUsage(supply.estimate);
          if (failureClass) {
            refused.record(route, failureClass, failure);
            await reportFailure(route, failureClass, failure, reservationId);
          }
        }
      }

      if (finish !== null) {
        if (!contentStarted) yield { type: 'start', routeId: route.routeId };
        if (attempt.usage) yield { type: 'usage', usage: attempt.usage };
        yield { type: 'finish', reason: finish };
        return;
      }
      if (!failure || signal?.aborted) return; // the failure is a consequence of the abort
      options.onAttemptFailed?.(attempt, failure);
      if (contentStarted || !failure.failover) {
        yield { type: 'error', error: toCustomerError(failure) };
        return;
      }
      // Missing capacity is not the provider's failure; the customer hears "no eligible route".
      if (!attempt.failureClass || !SHORTAGES.includes(attempt.failureClass)) lastError = failure;
      // A timed-out request may still be running (and billed) upstream: not repeated there.
      if (
        attempt.result !== 'timeout' &&
        !(source && refused.blocks(route)) &&
        (tries.get(key) ?? 0) < policy.maxAttemptsPerRoute
      ) {
        const waitMs = outcome.kind === 'rate_limited' ? outcome.pauseMs : 0;
        if (waitMs <= policy.maxWaitMs) again.push({ route, waitMs });
      }
    }

    if (again.length === 0 || dispatches >= policy.maxAttempts) break;
    const backoff = policy.backoffMs * 2 ** round;
    const jittered = backoff / 2 + (Math.random() * backoff) / 2;
    const shortest = Math.min(...again.map((entry) => entry.waitMs));
    if (!(await pause(Math.max(jittered, shortest + 10), signal))) return;
    queue = again.map((entry) => entry.route);
  }

  yield {
    type: 'error',
    error: lastError
      ? toCustomerError(lastError)
      : new GatewayError(
          'no_eligible_route',
          'No provider is currently available for this model.',
          {
            retryAfterSeconds: 5,
          },
        ),
  };
}

/** Pessimistic until the outcome is known: "aborted, may have reached the provider". */
function attemptOn(route: RouteCandidate, heldCost = 0n): RouteAttempt {
  // The same until the engine has answered: not known to be prepaid.
  const overage = overageOf(route, null, heldCost);
  return {
    routeId: route.routeId,
    providerId: route.providerId,
    upstreamModel: route.upstreamModel,
    startedAt: new Date().toISOString(),
    firstByteMs: null,
    totalMs: 0,
    result: 'aborted',
    reachedProvider: true,
    usage: null,
    landedUnitCosts: route.landedUnitCosts,
    costVersionId: route.costVersionId,
    // A Phase 1 attempt looks exactly as before.
    ...(route.source?.accountId
      ? {
          supplyAccountId: route.source.accountId,
          costBasis: route.source.costBasis,
          planningUnitCosts: route.planningUnitCosts ?? null,
          costRateId: route.costRateId ?? null,
          capacityReservationId: null,
          failureClass: null,
          ...(overage ? { overage } : {}),
        }
      : {}),
  };
}

/** The supplier answered with an error, rather than not answering in time. */
const isDefinitive = (failure: UpstreamError | null): boolean =>
  failure !== null && failure.answeredStatus !== null && failure.attemptResult !== 'timeout';

async function withinGrace<T>(value: Promise<T | null>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ABORT_GRACE_MS);
  });
  try {
    return await Promise.race([value, late]);
  } finally {
    clearTimeout(timer);
  }
}

function outcomeOf(failure: UpstreamError): RouteOutcome {
  if (!failure.affectsHealth) return { kind: 'neutral' };
  if (failure.attemptResult === 'rate_limited') {
    const seconds = failure.details.retryAfterSeconds;
    return {
      kind: 'rate_limited',
      pauseMs:
        seconds === undefined ? DEFAULT_RATE_LIMIT_PAUSE_MS : Math.min(seconds, 3_600) * 1_000,
    };
  }
  return {
    kind: failure.attemptResult !== 'aborted' ? 'failure' : 'neutral',
  };
}

function isEmptyDelta(event: GatewayEvent): boolean {
  return (event.type === 'text_delta' || event.type === 'reasoning_delta') && event.text === '';
}

/** False when the caller aborted meanwhile. */
async function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return false;
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Races the adapter against the deadline and the caller's signal, so neither can hang us. */
async function nextEvent(
  iterator: AsyncIterator<GatewayEvent>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<IteratorResult<GatewayEvent> | 'timeout' | 'aborted'> {
  if (signal?.aborted) return 'aborted';
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const next = iterator.next();
  next.catch(() => undefined); // the loser of the race must not become an unhandled rejection
  try {
    return await Promise.race([
      next,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs));
      }),
      new Promise<'aborted'>((resolve) => {
        onAbort = () => resolve('aborted');
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
