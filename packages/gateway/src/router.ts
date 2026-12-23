// Priority router v1: eligibility, margin guard, ordered failover before the first content event.
import { GatewayError } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  CanonicalStreamEvent,
  FinishReason,
  ModelCapabilities,
  ProviderAdapter,
  ProviderKind,
  RouteAttempt,
  UnitPrices,
} from '@muxai/contracts';
import { toCustomerError, toUpstreamError, UpstreamError } from './errors.ts';
import { missingCapability } from './requirements.ts';
import type { CapabilityName } from './requirements.ts';

export interface RouteCandidate {
  routeId: string;
  providerId: string;
  providerKind: ProviderKind;
  upstreamModel: string;
  baseUrl: string;
  credentials: Record<string, string>;
  options: Record<string, unknown>;
  /** Lower number is tried first. */
  priority: number;
  /** Route and provider are both enabled. */
  enabled: boolean;
  healthy: boolean;
  capabilities: ModelCapabilities;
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
  'disabled' | 'unhealthy' | 'no_adapter' | 'capability' | 'margin' | 'cost_unknown';

export interface RouteSelection {
  eligible: RouteCandidate[];
  rejected: { routeId: string; reason: RouteRejection }[];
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

/** Compares unit costs only. A dimension with a cost but no permitted maximum counts as a breach. */
export function withinMarginGuard(landed: UnitPrices, max: UnitPrices): boolean {
  return UNIT_KEYS.every((key) => (landed[key] ?? 0n) <= (max[key] ?? 0n));
}

export function selectRoutes(
  candidates: readonly RouteCandidate[],
  criteria: {
    adapters: AdapterRegistry;
    required: readonly CapabilityName[];
    /** `null` = no guard applies. */
    maxLandedUnitCosts: UnitPrices | null;
  },
): RouteSelection {
  const eligible: RouteCandidate[] = [];
  const rejected: RouteSelection['rejected'] = [];
  for (const route of candidates) {
    const reason = rejectionReason(route, criteria);
    if (reason) rejected.push({ routeId: route.routeId, reason });
    else eligible.push(route);
  }
  eligible.sort((a, b) => a.priority - b.priority || (a.routeId < b.routeId ? -1 : 1));
  return { eligible, rejected };
}

function rejectionReason(
  route: RouteCandidate,
  criteria: Parameters<typeof selectRoutes>[1],
): RouteRejection | null {
  if (!route.enabled) return 'disabled';
  if (!route.healthy) return 'unhealthy';
  if (!criteria.adapters.has(route.providerKind)) return 'no_adapter';
  if (missingCapability(route.capabilities, criteria.required)) return 'capability';
  if (criteria.maxLandedUnitCosts) {
    // An unknown cost cannot be shown to respect the minimum margin.
    if (!route.landedUnitCosts) return 'cost_unknown';
    if (!withinMarginGuard(route.landedUnitCosts, criteria.maxLandedUnitCosts)) return 'margin';
  }
  return null;
}

export interface ExecuteOptions {
  /** Eligible routes in the order they should be tried. */
  routes: readonly RouteCandidate[];
  adapters: AdapterRegistry;
  request: CanonicalChatRequest;
  requestId: string;
  signal?: AbortSignal;
  /** Upper bound on upstream attempts for one request. */
  maxAttempts?: number;
  /** Operator diagnostics; receives sanitized `UpstreamError.detail` and the cause. */
  onAttemptFailed?: (attempt: RouteAttempt, error: UpstreamError) => void;
}

export interface ChatExecution {
  /**
   * `start` (first content is about to follow; no failover from here on), deltas, optional
   * `usage`, then `finish` — or a single terminal `error`. When the caller's signal aborts, the
   * stream just ends.
   */
  events: AsyncGenerator<CanonicalStreamEvent, void, undefined>;
  /** Filled while `events` is consumed; complete once it has ended. */
  attempts: RouteAttempt[];
}

/** After the finish reason, how long to wait for a usage report before completing without it. */
export const USAGE_GRACE_MS = 5_000;
export const DEFAULT_MAX_ATTEMPTS = 3;

export function executeChat(options: ExecuteOptions): ChatExecution {
  const attempts: RouteAttempt[] = [];
  return { attempts, events: run(options, attempts) };
}

async function* run(
  options: ExecuteOptions,
  attempts: RouteAttempt[],
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const { request, adapters, signal } = options;
  let lastError: UpstreamError | null = null;

  for (const route of options.routes.slice(0, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) {
    if (signal?.aborted) return;
    const adapter = adapters.get(route.providerKind);
    if (!adapter) continue;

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

    const controller = new AbortController();
    const stream = adapter.chat(request, {
      providerId: route.providerId,
      routeId: route.routeId,
      baseUrl: route.baseUrl,
      upstreamModel: route.upstreamModel,
      credentials: route.credentials,
      options: route.options,
      timeoutMs: route.totalTimeoutMs,
      signal: controller.signal,
      requestId: options.requestId,
    });
    const iterator = stream[Symbol.asyncIterator]();

    let contentStarted = false;
    let finish: FinishReason | null = null;
    let failure: UpstreamError | null = null;

    try {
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
          if (finish === null) return;
          break; // the answer is already complete
        }
        if (step === 'timeout') {
          failure = new UpstreamError(
            'upstream_timeout',
            'The model provider did not respond in time.',
            {
              attemptResult: 'timeout',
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
            failure = new UpstreamError('upstream_error', 'The model provider returned an error.');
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
    } catch (error) {
      failure = toUpstreamError(error);
    } finally {
      attempt.totalMs = elapsed();
      controller.abort();
      // Not awaited: an adapter that ignores its signal must not block the request.
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    }

    // Once the finish reason arrived the answer is complete; losing the trailing usage report
    // is not a failure (the caller estimates and flags it).
    if (finish !== null) {
      attempt.result = 'success';
      if (!contentStarted) yield { type: 'start', routeId: route.routeId };
      if (attempt.usage) yield { type: 'usage', usage: attempt.usage };
      yield { type: 'finish', reason: finish };
      return;
    }

    failure ??= new UpstreamError(
      'upstream_error',
      'The model provider ended the response unexpectedly.',
    );
    if (signal?.aborted) return; // failure is a consequence of the abort
    attempt.result = failure.attemptResult;
    attempt.reachedProvider = failure.reachedProvider;
    options.onAttemptFailed?.(attempt, failure);
    if (contentStarted || !failure.failover) {
      yield { type: 'error', error: toCustomerError(failure) };
      return;
    }
    lastError = failure;
  }

  yield {
    type: 'error',
    error: lastError
      ? toCustomerError(lastError)
      : new GatewayError('no_eligible_route', 'No provider is currently available for this model.'),
  };
}

function isEmptyDelta(event: CanonicalStreamEvent): boolean {
  return (event.type === 'text_delta' || event.type === 'reasoning_delta') && event.text === '';
}

/** Races the adapter against the deadline and the caller's signal, so neither can hang us. */
async function nextEvent(
  iterator: AsyncIterator<CanonicalStreamEvent>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<IteratorResult<CanonicalStreamEvent> | 'timeout' | 'aborted'> {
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
