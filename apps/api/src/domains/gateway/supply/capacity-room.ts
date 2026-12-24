// What the quota windows of an account leave room for, from the figures of the capacity engine.
// Used to compare sources and to predict; the engine alone decides about a real request.
import type {
  AccountReserve,
  AvailabilityView,
  CapacityEstimate,
  CapacityReserveInput,
  QuotaWindowView,
} from '@muxai/contracts';
import type { MemberFacts } from '@muxai/gateway';

type QuotaFacts = Pick<MemberFacts, 'utilizationBps' | 'remainingRequests' | 'requestBps'>;

export function quotaFacts(
  view: AvailabilityView | undefined,
  estimate: CapacityEstimate,
): QuotaFacts {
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

/** Whether the account keeps its reserve after this request. What cannot be measured is not kept. */
export function keepsReserve(
  view: AvailabilityView | undefined,
  { reserveBps, reserveUnits }: AccountReserve,
  estimate: CapacityEstimate,
): boolean {
  const windows = (view?.windows ?? []).filter(
    ({ unit }) => !reserveUnits || unit === reserveUnits.unit,
  );
  if (windows.length === 0) return false;
  return windows.every((window) => {
    const left = window.available - demandOf(window.unit, estimate);
    return reserveUnits
      ? left >= BigInt(reserveUnits.amount)
      : left * 10_000n >= window.usableAllowance * BigInt(reserveBps ?? 0);
  });
}

/** The same for all that a policy keeps back from this request, as the engine then decides. */
export const keepsBack = (
  view: AvailabilityView | undefined,
  { bps, units }: NonNullable<CapacityReserveInput['keepBack']>,
  estimate: CapacityEstimate,
): boolean =>
  (bps === undefined || keepsReserve(view, { accountId: '', reserveBps: bps }, estimate)) &&
  (units === undefined ||
    keepsReserve(
      view,
      { accountId: '', reserveUnits: { unit: units.unit, amount: String(units.amount) } },
      estimate,
    ));

/** Whether a request fits, and whether a part of it would lie beyond the bundle. */
export function roomOn(
  view: AvailabilityView | undefined,
  estimate: CapacityEstimate,
  mayOverflow: boolean,
): 'fits' | 'beyond' | 'full' {
  const short = (view?.windows ?? []).filter(
    (window) => window.available < demandOf(window.unit, estimate),
  );
  if (short.length === 0) return 'fits';
  // As the engine decides: the seller charges on beyond the limit, and has not said that it is used up.
  const goesOn = short.every((window) => window.overflowMetered && !window.exhaustedUntil);
  return mayOverflow && goesOn ? 'beyond' : 'full';
}

/**
 * The figures after one more request on the account. A window of a group or an agreement is the
 * same one in the view of every account under it, so all of them have less left.
 */
export function afterRequest(
  views: ReadonlyMap<string, AvailabilityView>,
  accountId: string,
  estimate: CapacityEstimate,
): Map<string, AvailabilityView> {
  const used = new Set(views.get(accountId)?.windows.map(({ definitionId }) => definitionId));
  return new Map(
    [...views].map(([id, view]) => {
      if (!view.windows.some(({ definitionId }) => used.has(definitionId))) return [id, view];
      const windows = view.windows.map((window) => {
        if (!used.has(window.definitionId)) return window;
        const left = window.available - demandOf(window.unit, estimate);
        return { ...window, available: left > 0n ? left : 0n };
      });
      return [id, { ...view, windows, tightest: tightestOf(windows) ?? view.tightest }];
    }),
  );
}

function tightestOf(windows: readonly QuotaWindowView[]): AvailabilityView['tightest'] {
  let tightest: AvailabilityView['tightest'] = null;
  for (const { definitionId, available, usableAllowance: usable } of windows) {
    const utilizationBps = usable > 0n ? Number(((usable - available) * 10_000n) / usable) : 10_000;
    if (!tightest || utilizationBps > tightest.utilizationBps)
      tightest = { definitionId, remaining: available, utilizationBps };
  }
  return tightest;
}

function demandOf(unit: QuotaWindowView['unit'], estimate: CapacityEstimate): bigint {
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
