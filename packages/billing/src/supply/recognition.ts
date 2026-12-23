// The procurement book: landed cost and expense recognition, from immutable expense entries.
import type { ExpenseRecognition, NanoUsd, SupplyExpenseKind } from '@muxai/contracts';
import { divFloor } from '../integer.ts';

const DAY_MS = 86_400_000;

export interface ExpenseEntry {
  kind: SupplyExpenseKind;
  /** Signed: refunds, supplier credits and reversals of a payment are negative. */
  amount: NanoUsd;
  recognition: ExpenseRecognition;
  paidAt: Date;
  /** Start inclusive, end exclusive. */
  servicePeriodStart: Date | null;
  servicePeriodEnd: Date | null;
}

/** Usage fees are an expense of their own, next to the fixed cost of the capacity. */
const isFixed = (entry: Pick<ExpenseEntry, 'kind'>) => entry.kind !== 'INCREMENTAL_USAGE';

const sum = (entries: readonly Pick<ExpenseEntry, 'amount'>[]): NanoUsd =>
  entries.reduce((total, entry) => total + entry.amount, 0n);

/** What the operator paid for the capacity itself. */
export const purchaseCost = (entries: readonly ExpenseEntry[]): NanoUsd =>
  sum(entries.filter((e) => e.kind === 'PURCHASE' || e.kind === 'RENEWAL'));

/** Purchase, tax, verification and fees, less refunds and supplier credits. */
export const totalLandedCost = (
  entries: readonly Pick<ExpenseEntry, 'kind' | 'amount'>[],
): NanoUsd => sum(entries.filter(isFixed));

/** Whole days of a service period; a started day counts. */
export function periodDays(start: Date, end: Date): bigint {
  const span = BigInt(end.getTime() - start.getTime());
  if (span <= 0n) throw new RangeError('the service period must end after it starts');
  return -divFloor(-span, BigInt(DAY_MS));
}

/**
 * floor(total x elapsed days / total days). Days are complete 24-hour days since the start of the
 * period, clamped to it, so the figure equals the total once the period has ended. A negative total
 * is the exact opposite of the positive one.
 */
export function straightLineRecognized(
  total: NanoUsd,
  start: Date,
  end: Date,
  asOf: Date,
): NanoUsd {
  const days = periodDays(start, end);
  if (asOf >= end) return total;
  if (asOf <= start) return 0n;
  const elapsed = divFloor(BigInt(asOf.getTime() - start.getTime()), BigInt(DAY_MS));
  const magnitude = divFloor((total < 0n ? -total : total) * elapsed, days);
  return total < 0n ? -magnitude : magnitude;
}

/**
 * Expense recognized up to `asOf`. Straight-line entries of the same service period are added up
 * before the division: a term's tax and fees must not lose a nano-USD each.
 */
export const recognizedExpense = (entries: readonly ExpenseEntry[], asOf: Date): NanoUsd =>
  recognized(entries, asOf, (paidAt) => paidAt <= asOf);

function recognized(
  entries: readonly ExpenseEntry[],
  asOf: Date,
  isPaid: (paidAt: Date) => boolean,
): NanoUsd {
  let total = 0n;
  const periods = new Map<string, { start: Date; end: Date; total: NanoUsd }>();
  for (const entry of entries) {
    if (entry.recognition === 'IMMEDIATE') {
      if (isPaid(entry.paidAt)) total += entry.amount;
      continue;
    }
    const { servicePeriodStart: start, servicePeriodEnd: end } = entry;
    if (!start || !end) throw new RangeError('straight-line recognition needs a service period');
    const key = `${String(start.getTime())}:${String(end.getTime())}`;
    const period = periods.get(key) ?? { start, end, total: 0n };
    period.total += entry.amount;
    periods.set(key, period);
  }
  for (const period of periods.values()) {
    total += straightLineRecognized(period.total, period.start, period.end, asOf);
  }
  return total;
}

/**
 * Fixed cost recognized before `boundary`, the end (exclusive) of a period. The cost of a period is
 * the difference of its two boundaries, so adjacent periods add up without gap or overlap.
 */
export const fixedExpenseBefore = (entries: readonly ExpenseEntry[], boundary: Date): NanoUsd =>
  recognized(entries.filter(isFixed), boundary, (paidAt) => paidAt < boundary);

/** Invoiced usage fees recognized before `boundary`. */
export const incrementalExpenseBefore = (
  entries: readonly ExpenseEntry[],
  boundary: Date,
): NanoUsd =>
  recognized(
    entries.filter((entry) => !isFixed(entry)),
    boundary,
    (paidAt) => paidAt < boundary,
  );

/** Fixed cost of the capacity recognized up to `asOf`; usage fees are separate. */
export const recognizedFixedExpense = (entries: readonly ExpenseEntry[], asOf: Date): NanoUsd =>
  recognizedExpense(entries.filter(isFixed), asOf);

/** Usage fees that were invoiced instead of metered per request, recognized up to `asOf`. */
export const recognizedIncrementalExpense = (
  entries: readonly ExpenseEntry[],
  asOf: Date,
): NanoUsd =>
  recognizedExpense(
    entries.filter((entry) => !isFixed(entry)),
    asOf,
  );
