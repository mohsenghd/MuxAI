// Route eligibility and execution: margin guard, admission through the shared route state, bounded
// retries with backoff, and failover before the first content event only.
import { GatewayError } from '@muxai/contracts';
import type {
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
  UnitPrices,
  UpstreamContext,
} from '@muxai/contracts';
import { toCustomerError, toUpstreamError, UpstreamError } from './errors.ts';
import { missingCapability } from './requirements.ts';
import type { CapabilityName } from './requirements.ts';
import { MemoryRouteStateStore } from './route-state.ts';
import type { RouteLease, RouteOutcome, RouteStateStore } from './route-state.ts';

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
}

export type AdapterRegistry = ReadonlyMap<ProviderKind, ProviderAdapter>;

export type RouteRejection =
  | 'disabled'
  | 'unhealthy'
  | 'no_adapter'
  | 'capability'
  | 'context_window'
  | 'margin'
  | 'cost_unknown';

export interface RouteSelection {
  eligible: RouteCandidate[];
  rejected: { routeId: string; reason: RouteRejection }[];
}

export interface SelectionCriteria {
  adapters: AdapterRegistry;
  required: readonly CapabilityName[];
  /** `null` = no guard applies. */
  maxLandedUnitCosts: UnitPrices | null;
  /** Prompt plus requested output. */
  contextTokens?: number;
}

const UNIT_KEYS = [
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
    const reason = rejectionReason(route, criteria);
    if (reason) rejected.push({ routeId: route.routeId, reason });
    else eligible.push(route);
  }
  return { eligible, rejected };
}

const MEDIA_CAPABILITIES = ['image', 'audio', 'video'] as const;

function rejectionReason(
  route: RouteCandidate,
  criteria: SelectionCriteria,
): RouteRejection | null {
  if (!route.enabled) return 'disabled';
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
  if (criteria.maxLandedUnitCosts) {
    // An unknown cost cannot be shown to respect the minimum margin.
    if (!route.landedUnitCosts) return 'cost_unknown';
    if (!withinMarginGuard(route.landedUnitCosts, criteria.maxLandedUnitCosts)) return 'margin';
  }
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

export interface ExecuteOptions {
  /** Eligible routes in the order they should be tried. */
  routes: readonly RouteCandidate[];
  adapters: AdapterRegistry;
  requestId: string;
  signal?: AbortSignal;
  retry?: Partial<RetryPolicy>;
  state?: RouteStateStore;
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
  return { attempts, events: run(options, open, attempts, usageAfterAbort) };
}

async function* run(
  options: ExecuteOptions,
  open: Open,
  attempts: RouteAttempt[],
  usageAfterAbort?: UsageAfterAbort,
): AsyncGenerator<GatewayEvent, void, undefined> {
  const { adapters, signal } = options;
  const policy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  const state = options.state ?? new MemoryRouteStateStore();
  const tries = new Map<string, number>();
  let lastError: UpstreamError | null = null;
  let queue = [...options.routes];

  for (let round = 0; queue.length > 0; round += 1) {
    const again: { route: RouteCandidate; waitMs: number }[] = [];
    for (const route of queue) {
      if (signal?.aborted) return;
      if (attempts.length >= policy.maxAttempts) break;
      const adapter = adapters.get(route.providerKind);
      if (!adapter) continue;
      const lease: RouteLease = {
        routeId: route.routeId,
        leaseId: `${options.requestId}:${attempts.length}`,
        maxConcurrency: route.maxConcurrency,
        ttlMs: route.totalTimeoutMs + 10_000,
      };
      if ((await state.acquire(lease)) !== 'admitted') continue;
      if (signal?.aborted) {
        // Nothing was sent, so no attempt is recorded: it would keep the customer's hold.
        await state.release(lease, { kind: 'neutral' });
        return;
      }

      const startedAt = performance.now();
      const elapsed = (): number => Math.round(performance.now() - startedAt);
      // Pushed before dispatch and pessimistic by default: if the consumer walks away at any
      // point, the record says "aborted, may have reached the provider".
      const attempt: RouteAttempt = {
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
      };
      attempts.push(attempt);
      tries.set(route.routeId, (tries.get(route.routeId) ?? 0) + 1);

      const controller = new AbortController();
      let outcome: RouteOutcome = { kind: 'neutral' };
      let iterator: AsyncIterator<GatewayEvent> | undefined;
      let contentStarted = false;
      let finish: FinishReason | null = null;
      let failure: UpstreamError | null = null;

      try {
        iterator = open(adapter, {
          providerId: route.providerId,
          routeId: route.routeId,
          baseUrl: route.baseUrl,
          upstreamModel: route.upstreamModel,
          credentials: route.credentials,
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
            failure = toUpstreamError(event.error);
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
        failure = toUpstreamError(error);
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
      lastError = failure;
      // A timed-out request may still be running (and billed) upstream: not repeated there.
      if (
        attempt.result !== 'timeout' &&
        (tries.get(route.routeId) ?? 0) < policy.maxAttemptsPerRoute
      ) {
        const waitMs = outcome.kind === 'rate_limited' ? outcome.pauseMs : 0;
        if (waitMs <= policy.maxWaitMs) again.push({ route, waitMs });
      }
    }

    if (again.length === 0 || attempts.length >= policy.maxAttempts) break;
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
