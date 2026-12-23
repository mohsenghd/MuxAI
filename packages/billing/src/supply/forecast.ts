// Forecasts and purchase advice from the trailing average. Never an accounting figure: results and
// forecasts are kept in separate fields everywhere.
import { BPS_DENOMINATOR } from '@muxai/contracts';
import { assertBps, divCeil, divFloor, divHalfUp } from '../integer.ts';

const DAY_MS = 86_400_000n;

const span = (from: Date, to: Date): bigint => BigInt(to.getTime() - from.getTime());

/** Units or nUSD per day over an observed period, rounded half up. `null` without a period. */
export function dailyAverage(observed: bigint, from: Date, to: Date): bigint | null {
  const elapsed = span(from, to);
  return elapsed <= 0n ? null : divHalfUp(observed * DAY_MS, elapsed);
}

/**
 * What `observed` units (or nUSD) between `from` and `to` become by `until` at the same pace.
 * Divided once, from the observation itself and not from a rounded daily average.
 */
export function projectForward(
  observed: bigint,
  observation: { from: Date; to: Date },
  until: Date,
): bigint {
  const elapsed = span(observation.from, observation.to);
  if (elapsed <= 0n) throw new RangeError('a projection needs an observed period');
  const ahead = span(observation.to, until);
  return ahead <= 0n ? 0n : divFloor(observed * ahead, elapsed);
}

/** Part of a term's allowance that falls into [from, to). */
export function allowanceWithin(
  allowance: bigint,
  term: { start: Date; end: Date },
  from: Date,
  to: Date,
): bigint {
  const start = from > term.start ? from : term.start;
  const end = to < term.end ? to : term.end;
  return end <= start ? 0n : divFloor(allowance * span(start, end), span(term.start, term.end));
}

export interface PurchaseNeed {
  /** Demand plus the reserve. */
  requiredUnits: bigint;
  /** Never negative. */
  shortageUnits: bigint;
  /** Whole subscriptions; `null` when it is not known what one of them brings. */
  quantity: bigint | null;
}

export function purchaseNeed(input: {
  demandUnits: bigint;
  reserveBps: number;
  availableUnits: bigint;
  /** Usable units one more subscription brings over the same period. */
  unitsPerSubscription: bigint | null;
}): PurchaseNeed {
  const { demandUnits, availableUnits, unitsPerSubscription } = input;
  const reserve = assertBps(input.reserveBps, 10_000, 'operational reserve');
  const requiredUnits = divCeil(demandUnits * (BPS_DENOMINATOR + reserve), BPS_DENOMINATOR);
  const shortageUnits = requiredUnits > availableUnits ? requiredUnits - availableUnits : 0n;
  let quantity: bigint | null = 0n;
  if (shortageUnits > 0n) {
    quantity =
      unitsPerSubscription === null || unitsPerSubscription <= 0n
        ? null
        : divCeil(shortageUnits, unitsPerSubscription);
  }
  return { requiredUnits, shortageUnits, quantity };
}
