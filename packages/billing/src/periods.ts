// Calendar arithmetic for budgets and subscriptions. UTC only.
import type { NanoUsd } from '@muxai/contracts';
import { divFloor } from './integer.ts';

/** `date` plus whole months. A missing day becomes the last day: 31 Jan + 1 month = 28/29 Feb. */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(date.getUTCDate() < lastDay ? date.getUTCDate() : lastDay);
  return result;
}

export function startOfUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export interface UsagePeriod {
  start: Date;
  /** Exclusive: the next reset. */
  end: Date;
}

/**
 * The monthly usage period containing `at`. Always counted from the anchor, so a subscription
 * started on 31 January resets on 28 February and then on 31 March.
 */
export function usagePeriodAt(anchor: Date, at: Date): UsagePeriod {
  if (at < anchor) throw new RangeError('the moment is before the anchor');
  let index =
    (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + at.getUTCMonth() - anchor.getUTCMonth();
  if (addMonths(anchor, index) > at) index -= 1;
  return { start: addMonths(anchor, index), end: addMonths(anchor, index + 1) };
}

export interface RecognitionTerm {
  /** Price paid for the term. */
  amount: NanoUsd;
  startsAt: Date;
  endsAt: Date;
  /** Service ended early. */
  cancelledAt: Date | null;
  refunds: { amount: NanoUsd; at: Date }[];
}

/** Share of the price earned by elapsed time alone, ignoring cancellation. */
export function straightLineEarned(
  term: Pick<RecognitionTerm, 'amount' | 'startsAt' | 'endsAt'>,
  at: Date,
): NanoUsd {
  if (at <= term.startsAt) return 0n;
  if (at >= term.endsAt) return term.amount;
  const elapsed = BigInt(at.getTime() - term.startsAt.getTime());
  return divFloor(term.amount * elapsed, BigInt(term.endsAt.getTime() - term.startsAt.getTime()));
}

/**
 * Subscription revenue recognized before `asOf`: straight-line over the term. After an early
 * cancellation no service is owed, so everything not refunded is recognized at that moment.
 */
export function recognizedRevenue(term: RecognitionTerm, asOf: Date): NanoUsd {
  if (!term.cancelledAt || asOf < term.cancelledAt) return straightLineEarned(term, asOf);
  const refunded = term.refunds.filter((r) => r.at < asOf).reduce((sum, r) => sum + r.amount, 0n);
  return term.amount - refunded;
}
