// The procurement book: the only writer of `supply_expenses`. Entries are appended, never edited;
// the customer ledger is neither read nor written here.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  type Clock,
  type NanoUsd,
  type SupplyExpenseKind,
} from '@muxai/contracts';
import { normalizeExchangeRate, normalizeOriginalAmount, toNanoUsd } from '@muxai/billing';
import type { Prisma, SupplyExpense } from '@muxai/database';
import type { Reader, Tx } from './database.ts';

const BASE_CURRENCY = 'USD';
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
/** $1,000,000,000 per entry: keeps every sum far inside BIGINT. */
const MAX_ENTRY = 1_000_000_000_000_000_000n;

/** Entries that lower the cost carry a negative amount. */
export const isCreditKind = (kind: SupplyExpenseKind): boolean =>
  kind === 'REFUND' || kind === 'SUPPLIER_CREDIT';

export interface NewExpense {
  kind: SupplyExpenseKind;
  /** Decimal string with the sign of its kind. */
  originalAmount: string;
  currency: string;
  rateToUsd: string | null;
  paidAt: Date;
  accountId: string | null;
  termId: string | null;
  agreementId: string | null;
  servicePeriod: { start: Date; end: Date } | null;
  recognition: 'STRAIGHT_LINE' | 'IMMEDIATE';
  idempotencyKey: string;
  reference: string | null;
  note: string | null;
  recordedByUserId: string;
}

const invalid = (field: string, message: string) =>
  AppError.badRequest('VALIDATION_ERROR', message, { field });

/** Validates and converts once. The stored nano-USD amount never follows a later exchange rate. */
function toRow(entry: NewExpense, now: Date): Prisma.SupplyExpenseCreateManyInput {
  const { servicePeriod, ...rest } = entry;
  if (!CURRENCIES.has(entry.currency)) throw invalid('currency', 'Unknown currency code');
  let rateToUsd: string | null = null;
  let originalAmount: string;
  let amount: NanoUsd;
  try {
    if (entry.rateToUsd !== null) rateToUsd = normalizeExchangeRate(entry.rateToUsd);
  } catch {
    throw invalid('rateToUsd', 'The exchange rate must be a positive decimal');
  }
  if (entry.currency === BASE_CURRENCY) {
    if (rateToUsd !== null && rateToUsd !== '1') {
      throw invalid('rateToUsd', 'An amount in USD has no exchange rate');
    }
    rateToUsd = null;
  } else if (rateToUsd === null) {
    throw invalid('rateToUsd', 'The exchange rate to USD is required');
  }
  try {
    originalAmount = normalizeOriginalAmount(entry.originalAmount);
    amount = toNanoUsd(originalAmount, rateToUsd);
  } catch {
    throw invalid('amount', 'The amount must be a decimal with at most 9 fraction digits');
  }
  if (amount === 0n) throw invalid('amount', 'The amount is less than one nano-USD');
  if (amount > MAX_ENTRY || amount < -MAX_ENTRY) throw invalid('amount', 'The amount is too large');
  if (amount < 0n !== isCreditKind(entry.kind)) {
    throw invalid('amount', 'Only refunds and supplier credits are negative');
  }
  if (Number.isNaN(entry.paidAt.getTime())) throw invalid('paidAt', 'Invalid payment date');
  if (servicePeriod && !(servicePeriod.end > servicePeriod.start)) {
    throw invalid('servicePeriodEnd', 'The service period must end after it starts');
  }
  if (entry.recognition === 'STRAIGHT_LINE' && !servicePeriod) {
    throw invalid('servicePeriodStart', 'Straight-line recognition needs a service period');
  }
  return {
    ...rest,
    originalAmount,
    rateToUsd,
    amount,
    servicePeriodStart: servicePeriod?.start ?? null,
    servicePeriodEnd: servicePeriod?.end ?? null,
    createdAt: now,
  };
}

/** What must agree when an idempotency key is seen again. Texts may differ. */
const identity = (row: Prisma.SupplyExpenseCreateManyInput | SupplyExpense): string =>
  [
    row.kind,
    row.originalAmount,
    row.currency,
    row.rateToUsd,
    row.accountId,
    row.termId,
    row.agreementId,
    row.recognition,
    ...[row.paidAt, row.servicePeriodStart, row.servicePeriodEnd].map(
      (date) => date && new Date(date).toISOString(),
    ),
  ].join('|');

@Injectable()
export class ExpenseBook {
  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  /**
   * Appends entries inside the caller's transaction. An entry whose idempotency key is already
   * recorded is returned as it was recorded; the same key for something else is refused.
   */
  async append(
    tx: Tx,
    entries: readonly NewExpense[],
  ): Promise<{ rows: SupplyExpense[]; created: number }> {
    const wanted = entries.map((entry) => toRow(entry, this.clock.now()));
    // ON CONFLICT DO NOTHING: a unique violation would abort the caller's transaction. It waits for
    // a concurrent writer of the same key, whose entry the next statement then sees.
    const { count } = await tx.supplyExpense.createMany({ data: wanted, skipDuplicates: true });
    const recorded = await tx.supplyExpense.findMany({
      where: { idempotencyKey: { in: wanted.map((row) => row.idempotencyKey) } },
    });
    const byKey = new Map(recorded.map((row) => [row.idempotencyKey, row]));
    const rows = wanted.map((row) => {
      const found = byKey.get(row.idempotencyKey);
      if (!found || found.reversalOfId !== null || identity(found) !== identity(row)) {
        throw AppError.conflict(
          'IDEMPOTENCY_KEY_REUSED',
          'This idempotency key was used for a different expense',
          { idempotencyKey: row.idempotencyKey },
        );
      }
      return found;
    });
    return { rows: [...new Set(rows)], created: count };
  }

  /** The mirror image of an entry. `null` when it has a reversal already. */
  async reverse(
    tx: Tx,
    original: SupplyExpense,
    by: { userId: string; reason: string },
  ): Promise<SupplyExpense | null> {
    const { originalAmount } = original;
    const idempotencyKey = `reversal:${original.id}`;
    const { count } = await tx.supplyExpense.createMany({
      data: {
        ...original,
        id: undefined,
        originalAmount: originalAmount.startsWith('-')
          ? originalAmount.slice(1)
          : `-${originalAmount}`,
        amount: -original.amount,
        idempotencyKey,
        note: by.reason,
        reversalOfId: original.id,
        recordedByUserId: by.userId,
        createdAt: this.clock.now(),
      },
      skipDuplicates: true,
    });
    if (count === 0) return null;
    return tx.supplyExpense.findUniqueOrThrow({ where: { idempotencyKey } });
  }

  /** Fixed cost per term, from the recorded entries. A term without entries cost nothing. */
  async landedCosts(db: Reader, termIds: readonly string[]): Promise<Map<string, NanoUsd>> {
    const sums = await db.supplyExpense.groupBy({
      by: ['termId'],
      where: { termId: { in: [...termIds] }, kind: { not: 'INCREMENTAL_USAGE' } },
      _sum: { amount: true },
    });
    const costs = new Map(termIds.map((id) => [id, 0n]));
    for (const row of sums) if (row.termId) costs.set(row.termId, row._sum.amount ?? 0n);
    return costs;
  }

  /** Account, agreement and service period of a term, as recorded with its purchase. */
  async term(db: Reader, termId: string) {
    const rows = await db.supplyExpense.findMany({
      where: { termId, servicePeriodStart: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const row = rows.find((r) => r.kind === 'PURCHASE' || r.kind === 'RENEWAL') ?? rows[0];
    if (!row?.servicePeriodStart || !row.servicePeriodEnd) return null;
    return {
      accountId: row.accountId,
      agreementId: row.agreementId,
      period: { start: row.servicePeriodStart, end: row.servicePeriodEnd },
    };
  }
}
