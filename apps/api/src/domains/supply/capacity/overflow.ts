// Metered use beyond prepaid capacity (D-P3-7, D-P3-13). The approved agreement authorizes it with
// one figure for its whole life; an account or a group can have a tighter cap with a period. The
// worst case of a request is held on every cap that applies, before it is sent, or on none.
//
// Caps are locked last, in ID order. The same amounts stand on every cap of a reservation.
import { billableQuantities, meteredCost, worstCaseOverflowCost } from '@muxai/billing';
import { AppError } from '@muxai/contracts';
import type { CapacityOverage, NormalizedUsage, UnitPrices } from '@muxai/contracts';
import type { Prisma, SupplyOverflowCap, SupplyOverflowUsage } from '@muxai/database';
import type { Refusal } from './admission.ts';
import type { Tx } from './database.ts';
import type { AccountScopes, QuotaState } from './quota-state.ts';
import type { Quantities } from './quota-units.ts';
import { inScopes } from './scope-state.ts';

// ---------------------------------------------------------------- cost

/** The most these quantities can cost, by the rule of every hold; `null` = something has no price. */
const mostOf = (q: Quantities, prices: UnitPrices): bigint | null =>
  worstCaseOverflowCost(
    {
      requests: Number(q.requests),
      inputTokens: Number(q.inputTokens + q.cachedInputTokens + q.cacheWriteTokens),
      maxOutputTokens: Number(q.outputTokens),
      images: Number(q.images),
      audioMs: Number(q.audioMs),
      videoMs: Number(q.videoMs),
    },
    prices,
  );

const PRICES = ['input', 'cachedInput', 'cacheWrite', 'output'] as const;
const OPTIONAL_PRICES = ['perImage', 'perAudioSecond', 'perVideoSecond', 'perRequest'] as const;

export const storedPrices = (prices: UnitPrices): Prisma.InputJsonObject =>
  Object.fromEntries(
    [...PRICES, ...OPTIONAL_PRICES].flatMap((name) => {
      const price = prices[name];
      return price === undefined ? [] : [[name, price.toString()]];
    }),
  );

function readPrices(stored: Prisma.JsonValue): UnitPrices {
  const text = stored as Record<string, string>;
  const required = PRICES.map((name) => [name, BigInt(text[name]!)]);
  const optional = OPTIONAL_PRICES.flatMap((name) =>
    text[name] === undefined ? [] : [[name, BigInt(text[name])]],
  );
  return Object.fromEntries([...required, ...optional]) as unknown as UnitPrices;
}

// ---------------------------------------------------------------- caps

export interface Cap {
  /** `null`: the agreement's counter before the first overflow; nothing stands against it. */
  row: SupplyOverflowCap | null;
  scope: SupplyOverflowCap['scope'];
  scopeId: string;
  /** The cap's own figure, or the one of the approved agreement. */
  limit: bigint;
}

const open = (scopes: AccountScopes): Prisma.SupplyOverflowCapWhereInput => ({
  archivedAt: null,
  ...inScopes(scopes),
});

function capsOf(
  rows: SupplyOverflowCap[],
  { agreementId }: AccountScopes,
  agreementCap: bigint,
): Cap[] {
  const caps = rows.map((row): Cap => ({
    row,
    scope: row.scope,
    scopeId: row.scopeId,
    limit: row.capCost ?? agreementCap,
  }));
  return caps.some(({ scope }) => scope === 'AGREEMENT')
    ? caps
    : [...caps, { row: null, scope: 'AGREEMENT', scopeId: agreementId, limit: agreementCap }];
}

export async function readCaps(
  tx: Tx,
  scopes: AccountScopes,
  agreementCap: bigint,
): Promise<Cap[]> {
  const rows = await tx.supplyOverflowCap.findMany({
    where: open(scopes),
    orderBy: { id: 'asc' },
  });
  return capsOf(rows, scopes, agreementCap);
}

/** The row that counts against the agreement's figure; the first overflow creates it. */
export async function ensureAgreementRow(tx: Tx, agreementId: string, now: Date): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO supply_overflow_caps (id, scope, scope_id, valid_from, created_at, updated_at)
    VALUES (gen_random_uuid()::text, 'AGREEMENT', ${agreementId}, ${now}, ${now}, ${now})
    ON CONFLICT (scope, scope_id) WHERE archived_at IS NULL DO NOTHING`;
}

export async function lockCaps(
  tx: Tx,
  scopes: AccountScopes,
  agreementCap: bigint,
): Promise<Cap[]> {
  let locked: string[] = [];
  for (;;) {
    const rows = await tx.supplyOverflowCap.findMany({
      where: open(scopes),
      orderBy: { id: 'asc' },
    });
    // While waiting for a lock a cap may have been replaced; the new one counts, not the old one.
    if (locked.length > 0 && rows.every(({ id }) => locked.includes(id))) {
      return capsOf(rows, scopes, agreementCap);
    }
    locked = rows.map(({ id }) => id);
    await lockRows(tx, locked);
  }
}

const lockRows = (tx: Tx, ids: string[]): Promise<unknown> =>
  tx.$queryRaw`
    SELECT id FROM supply_overflow_caps WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;

/** Held, spent and possibly spent. */
export const usedOf = ({ heldCost, spentCost, openCost }: SupplyOverflowCap): bigint =>
  heldCost + spentCost + openCost;

export const inPeriod = ({ row }: Cap, now: Date): boolean =>
  row === null || (row.validFrom <= now && (row.validTo === null || row.validTo > now));

/** Never negative. Outside its period a cap admits nothing; it does not fall away. */
export function roomOf(cap: Cap, now: Date): bigint {
  if (!inPeriod(cap, now)) return 0n;
  const room = cap.limit - (cap.row ? usedOf(cap.row) : 0n);
  return room > 0n ? room : 0n;
}

/** The cap with the least room. */
export const tightestCap = (caps: Cap[], now: Date): Cap =>
  caps.reduce((a, b) => (roomOf(a, now) <= roomOf(b, now) ? a : b));

export function capRefusal({ scope, scopeId }: Cap): Refusal {
  return {
    reason: 'overflow_cap',
    limitedBy: { kind: 'overflow_cap', scope, scopeId },
    resetsAt: null,
  };
}

/** The condition repeats the decision, so the database itself refuses an excess. */
export async function holdOnCaps(tx: Tx, caps: Cap[], cost: bigint, now: Date): Promise<void> {
  for (const { row, limit } of caps) {
    if (!row) throw new Error('the counter of the agreement is missing');
    const changed = await tx.$executeRaw`
      UPDATE supply_overflow_caps SET held_cost = held_cost + ${cost}, updated_at = ${now}
       WHERE id = ${row.id} AND archived_at IS NULL
         AND held_cost + spent_cost + open_cost + ${cost} <= ${limit}`;
    if (changed !== 1) throw new Error(`overflow cap ${row.id} changed under its lock`);
  }
}

// ---------------------------------------------------------------- reserving

/** Whether the seller goes on beyond this limit and charges, instead of refusing. */
const mayPass = (state: QuotaState): boolean =>
  state.definition.overflowMetered &&
  state.outside === null &&
  state.exhaustedUntil === null &&
  !(state.stale && state.definition.stalePolicy === 'BLOCK_WHEN_STALE');

/** Divides a demand into what the limit still covers and what an overflow would take. */
export function withOverflow<D extends { state: QuotaState; amount: bigint }>(
  demand: D,
): D & { beyond: bigint } {
  const { state, amount } = demand;
  const covered = mayPass(state) && state.available < amount ? state.available : amount;
  return { ...demand, amount: covered, beyond: amount - covered };
}

// ---------------------------------------------------------------- settling

/** One metered limit at settlement. */
export interface Part {
  actual: bigint;
  /**
   * What is taken off the prepaid amount: all that nobody has certainly consumed yet. What others
   * hold, and what lost requests are only estimated to have used, may still be there.
   */
  counted: bigint;
  /** The request had a part of the limit itself: use of others in its place may be the metered one. */
  hadShare: boolean;
  /** The most that may have been beyond the prepaid amount, if all others use what they hold. */
  beyondAtMost: bigint;
  /**
   * The supplier calls it used up, its validity ended, or its room came after the request was sent:
   * what is left does not say who paid.
   */
  doubtful: boolean;
  /** Old figures are good enough for a request that fits, not to call one metered. */
  stale: boolean;
}

/** What the attempt used, as far as it matters for the overflow. */
export interface Used {
  /** The supplier's own count; `null` = nobody has one. */
  measured: NormalizedUsage | null;
  atMost: Quantities;
  /** The supplier refused to serve it at all, so there is nothing it could charge for. */
  notServed: boolean;
}

export interface Closing {
  split: 'NONE' | 'KNOWN' | 'UNKNOWN';
  usage: NormalizedUsage | null;
  cost: bigint | null;
  openCost: bigint | null;
}

export const NOTHING_METERED: Closing = { split: 'NONE', usage: null, cost: 0n, openCost: null };

/**
 * A request is never both prepaid and metered: one that lies on the boundary is UNKNOWN, with its
 * whole metered cost as the most it can have cost, until somebody reads the seller's bill. The
 * boundary is as wide as what other requests hold or are estimated to have used: KNOWN needs a
 * limit that is consumed, whatever becomes of them.
 */
export function splitOf(row: SupplyOverflowUsage, parts: Part[], used: Used): Closing {
  const touched = parts.filter(({ actual }) => actual > 0n);
  if (used.notServed) return NOTHING_METERED;
  if (touched.every(({ beyondAtMost, doubtful }) => beyondAtMost === 0n && !doubtful)) {
    return NOTHING_METERED;
  }
  const prices = readPrices(row.unitCosts);
  const { measured } = used;
  const metered = measured && meteredCost(billableQuantities(measured), prices);
  if (
    metered !== null &&
    touched.every(({ doubtful, stale }) => !doubtful && !stale) &&
    touched.some(({ counted, hadShare }) => counted === 0n && !hadShare)
  ) {
    return { split: 'KNOWN', usage: measured, cost: metered, openCost: null };
  }
  const most = metered ?? mostOf(used.atMost, prices);
  return { split: 'UNKNOWN', usage: null, cost: null, openCost: most ?? row.heldCost };
}

interface Amounts {
  held: bigint;
  spent: bigint;
  open: bigint;
}

const amountsOf = (row: SupplyOverflowUsage): Amounts =>
  row.closedAt === null
    ? { held: row.heldCost, spent: 0n, open: 0n }
    : { held: 0n, spent: row.cost ?? 0n, open: row.resolvedAt ? 0n : (row.openCost ?? 0n) };

/** Moves the amounts of one reservation on its caps. A cost that arose is never dropped. */
async function change(
  tx: Tx,
  row: SupplyOverflowUsage,
  data: Prisma.SupplyOverflowUsageUncheckedUpdateInput,
  now: Date,
): Promise<SupplyOverflowUsage> {
  const updated = await tx.supplyOverflowUsage.update({
    where: { reservationId: row.reservationId },
    data,
  });
  const [before, after] = [amountsOf(row), amountsOf(updated)];
  const [held, spent, open] = [
    after.held - before.held,
    after.spent - before.spent,
    after.open - before.open,
  ];
  if (held === 0n && spent === 0n && open === 0n) return updated;
  await lockRows(tx, row.capIds);
  const changed = await tx.$executeRaw`
    UPDATE supply_overflow_caps
       SET held_cost = held_cost + ${held}, spent_cost = spent_cost + ${spent},
           open_cost = open_cost + ${open}, updated_at = ${now}
     WHERE id = ANY(${row.capIds})`;
  if (changed !== row.capIds.length) throw new Error('Incomplete overflow cap history');
  return updated;
}

/** The reservation must be locked. */
export function closeOverflow(
  tx: Tx,
  row: SupplyOverflowUsage,
  { split, usage, cost, openCost }: Closing,
  now: Date,
): Promise<SupplyOverflowUsage> {
  const overflowUsage = usage ? { overflowUsage: { ...usage } } : {};
  return change(tx, row, { split, cost, openCost, ...overflowUsage, closedAt: now }, now);
}

/**
 * A dispatch without a metered rate has no overflow row. Only a real disputed attempt with
 * an invoice in this transaction can establish one. Use the original agreement and group
 * chain, never the account's current contract or a replacement cap. This row is immediately
 * resolved in the same transaction: no rate is inferred and it is never used to price traffic.
 */
export async function invoiceOnly(tx: Tx, reservationId: string, cost: bigint, now: Date) {
  const reservation = await tx.supplyCapacityReservation.findUniqueOrThrow({
    where: { id: reservationId },
  });
  const { accountId, agreementId, createdAt, closedAt, dispatchedAt } = reservation;
  if (!dispatchedAt || !closedAt) return null;
  const attempt = await tx.usageAttempt.findFirst({
    where: {
      capacityReservationId: reservationId,
      supplyAccountId: accountId,
      overflowSplit: 'UNKNOWN',
      overflowResolvedCost: cost,
    },
    select: { id: true },
  });
  if (!attempt) return null;
  await ensureAgreementRow(tx, agreementId, now);
  const caps = await tx.supplyOverflowCap.findMany({
    where: {
      AND: [
        inScopes(reservation),
        {
          OR: [
            { scope: 'AGREEMENT', archivedAt: null },
            {
              scope: { not: 'AGREEMENT' },
              createdAt: { lte: createdAt },
              OR: [{ archivedAt: null }, { archivedAt: { gt: createdAt } }],
            },
          ],
        },
      ],
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return tx.supplyOverflowUsage.create({
    data: {
      reservationId,
      accountId,
      createdAt,
      closedAt,
      capIds: caps.map(({ id }) => id),
      heldCost: 0n,
      cost: 0n,
      split: 'NONE',
      unitCosts: {},
      costRateId: 'invoice-only',
    },
  });
}

/** The cost somebody read from the seller's bill, which may be higher than what was held open. */
export function resolveOpen(
  tx: Tx,
  row: SupplyOverflowUsage,
  { cost, operatorUserId, reason }: { cost: bigint; operatorUserId: string; reason: string },
  now: Date,
): Promise<SupplyOverflowUsage> {
  return change(
    tx,
    row,
    {
      // An invoice can establish a charge without identifying the units metered. Keep the
      // original zero exposure and the quota counts. Only the supplier money changes.
      ...(row.split === 'NONE' ? { split: 'UNKNOWN', openCost: 0n } : {}),
      cost,
      resolvedAt: now,
      resolvedByUserId: operatorUserId,
      resolutionReason: reason,
    },
    now,
  );
}

/**
 * Billing found that a metered cost does not add up, and an operator stated the right one. The row
 * and the caps carry the figure that counts; what it was before stays in the correction.
 */
export async function correctKnown(
  tx: Tx,
  row: SupplyOverflowUsage,
  { cost, operatorUserId, reason }: { cost: bigint; operatorUserId: string; reason: string },
  now: Date,
): Promise<void> {
  // The reservation is locked, so nobody else corrects it meanwhile.
  const inserted = await tx.$executeRaw`
    INSERT INTO supply_overflow_corrections
           (id, reservation_id, previous_cost, cost, operator_user_id, reason, created_at)
    SELECT gen_random_uuid()::text, ${row.reservationId}, ${row.cost}, ${cost}, ${operatorUserId},
           ${reason}, ${now}
     WHERE NOT EXISTS (SELECT 1 FROM supply_overflow_corrections
                        WHERE reservation_id = ${row.reservationId})`;
  if (inserted !== 1) throw notOpen(row);
  await change(tx, row, { cost }, now);
}

export const notOpen = ({ split }: SupplyOverflowUsage): AppError =>
  AppError.conflict('OVERFLOW_NOT_OPEN', 'This overflow does not wait for a cost', {
    split: split ?? 'HELD',
  });

export const overageOf = (row: SupplyOverflowUsage): CapacityOverage => ({
  split: row.split ?? 'UNKNOWN',
  usage: row.split === 'KNOWN' ? (row.overflowUsage as unknown as NormalizedUsage) : null,
  heldCost: row.heldCost,
});
