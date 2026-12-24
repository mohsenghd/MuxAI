// The state of quota definitions at a moment, and the only code that changes window rows.
//
// The row of a definition is the lock of everything below it (windows, buckets). Whoever changes
// them first locks all definitions it needs in ascending ID order. Lock order of the engine:
// reservation, definitions, scope states, enforcement holds, overflow caps.
import type { QuotaRef, QuotaWindowView, UsageConfidence, UsageSource } from '@muxai/contracts';
import { USAGE_CONFIDENCE, USAGE_SOURCES } from '@muxai/contracts';
import type {
  Prisma,
  SupplyQuotaBucket,
  SupplyQuotaDefinition,
  SupplyQuotaWindow,
} from '@muxai/database';
import type { Tx } from './database.ts';
import { boundsAt, bucketAt, bucketFreeAt } from './window-bounds.ts';

export interface AccountScopes {
  accountId: string;
  agreementId: string;
  quotaGroupIds: string[];
}

export interface QuotaState {
  definition: SupplyQuotaDefinition;
  /** The stored current window; `null` when none is stored or the stored one has ended. */
  row: SupplyQuotaWindow | null;
  /** The stored window that has ended and must be closed before a new one opens. */
  ended: SupplyQuotaWindow | null;
  startsAt: Date;
  endsAt: Date | null;
  consumed: bigint;
  /** Held on this window, and by requests still running that were reserved on an earlier one. */
  reserved: bigint;
  /** The contractual allowance, or the supplier's own figure when that is lower. */
  allowance: bigint;
  /** After the safety margin for missing or old information. */
  usable: bigint;
  /** Never negative. */
  available: bigint;
  stale: boolean;
  lastSyncAt: Date | null;
  reportedAllowance: bigint | null;
  exhaustedAt: Date | null;
  exhaustedUntil: Date | null;
  /** A bundle outside its validity admits nothing. `null`: valid now, or not a bundle. */
  outside: 'NOT_STARTED' | 'OVER' | null;
  usageSource: UsageSource;
  confidence: UsageConfidence;
  /** ROLLING: buckets that still count, oldest first. */
  buckets: SupplyQuotaBucket[];
}

const CONFIDENCE: Record<UsageSource, UsageConfidence> = {
  SUPPLIER_REPORTED: 'CONFIRMED',
  MANUALLY_CONFIRMED: 'CONFIRMED',
  MEASURED: 'HIGH',
  ESTIMATED: 'LOW',
};

/** A figure made of parts is only as good as its weakest part. */
export function weakestSource(...sources: UsageSource[]): UsageSource {
  return USAGE_SOURCES[Math.max(...sources.map((s) => USAGE_SOURCES.indexOf(s)))] ?? 'ESTIMATED';
}
export function weakestConfidence(values: UsageConfidence[]): UsageConfidence {
  return USAGE_CONFIDENCE[Math.max(...values.map((c) => USAGE_CONFIDENCE.indexOf(c)))] ?? 'LOW';
}
export const confidenceOf = (source: UsageSource): UsageConfidence => CONFIDENCE[source];

// ---------------------------------------------------------------- reading

/** Definitions that apply to an account; `modelId` omitted = those of every model. */
export function appliesTo(
  scopes: AccountScopes,
  modelId?: string,
): Prisma.SupplyQuotaDefinitionWhereInput {
  return {
    archivedAt: null,
    AND: [
      {
        OR: [
          { scope: 'ACCOUNT', scopeId: scopes.accountId },
          { scope: 'QUOTA_GROUP', scopeId: { in: scopes.quotaGroupIds } },
          { scope: 'AGREEMENT', scopeId: scopes.agreementId },
        ],
      },
      modelId === undefined
        ? {}
        : { OR: [{ modelIds: { isEmpty: true } }, { modelIds: { has: modelId } }] },
    ],
  };
}

/** Locks the definitions that apply, plus the listed ones even if they are archived. */
export async function lockDefinitions(
  tx: Tx,
  scopes: AccountScopes | null,
  modelId: string | null,
  alwaysIds: string[] = [],
): Promise<SupplyQuotaDefinition[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM supply_quota_definitions
     WHERE id = ANY(${alwaysIds})
        OR (archived_at IS NULL
            AND ((scope = 'ACCOUNT' AND scope_id = ${scopes?.accountId ?? null})
              OR (scope = 'QUOTA_GROUP' AND scope_id = ANY(${scopes?.quotaGroupIds ?? []}))
              OR (scope = 'AGREEMENT' AND scope_id = ${scopes?.agreementId ?? null}))
            AND (${modelId}::text IS NULL OR cardinality(model_ids) = 0
                 OR ${modelId}::text = ANY(model_ids)))
     ORDER BY id
       FOR NO KEY UPDATE`;
  // Read again: the first statement may have waited for somebody who changed these rows.
  return tx.supplyQuotaDefinition.findMany({
    where: { id: { in: rows.map((row) => row.id) } },
    orderBy: { id: 'asc' },
  });
}

export async function loadStates(
  tx: Tx,
  definitions: SupplyQuotaDefinition[],
  now: Date,
): Promise<QuotaState[]> {
  if (definitions.length === 0) return [];
  const windows = await tx.supplyQuotaWindow.findMany({
    where: {
      definitionId: { in: definitions.map((d) => d.id) },
      OR: [{ current: true }, { reserved: { gt: 0n } }],
    },
  });
  const rolling = definitions.filter((d) => d.windowKind === 'ROLLING');
  const live = rolling.flatMap((d) => {
    const row = windows.find((w) => w.definitionId === d.id && w.current);
    if (!row) return [];
    const reach = ((d.windowSeconds ?? 0) + (d.bucketSeconds ?? 0)) * 1_000;
    return [{ windowId: row.id, startsAt: { gt: new Date(now.getTime() - reach) } }];
  });
  const buckets =
    live.length === 0
      ? []
      : await tx.supplyQuotaBucket.findMany({ where: { OR: live }, orderBy: { startsAt: 'asc' } });
  return definitions.map((definition) =>
    stateOf(
      definition,
      windows.filter((w) => w.definitionId === definition.id),
      buckets,
      now,
    ),
  );
}

function stateOf(
  definition: SupplyQuotaDefinition,
  windows: SupplyQuotaWindow[],
  allBuckets: SupplyQuotaBucket[],
  now: Date,
): QuotaState {
  const stored = windows.find((w) => w.current) ?? null;
  const hasEnded =
    definition.renews && stored !== null && stored.endsAt !== null && stored.endsAt <= now;
  const row = hasEnded ? null : stored;
  const ended = hasEnded ? stored : null;
  const bounds = row ?? boundsAt(definition, now, ended?.endsAt ?? null);
  const buckets = allBuckets.filter((b) => b.windowId === row?.id && b.amount > 0n);
  const rolling = definition.windowKind === 'ROLLING';

  const consumed = rolling ? sum(buckets.map((b) => b.amount)) : (row?.consumed ?? 0n);
  // A request that crossed the boundary will be counted in this window when it settles, so its
  // hold keeps limiting this window until then.
  const reserved = sum(windows.map((w) => w.reserved));

  const lastSyncAt = stored?.lastSyncAt ?? null;
  const reportedAllowance = stored?.reportedAllowance ?? null;
  const stale = isStale(definition, bounds.endsAt, lastSyncAt, now);
  const allowance =
    reportedAllowance !== null && reportedAllowance < definition.allowance
      ? reportedAllowance
      : definition.allowance;
  const usable = stale
    ? (allowance * BigInt(10_000 - definition.safetyMarginBps)) / 10_000n
    : allowance;
  const exhausted =
    stored !== null && stored.exhaustedUntil !== null && stored.exhaustedUntil > now;
  const free = usable - consumed - reserved;
  const outside = definition.renews
    ? null
    : now < bounds.startsAt
      ? 'NOT_STARTED'
      : bounds.endsAt !== null && now >= bounds.endsAt
        ? 'OVER'
        : null;

  const usageSource = rolling
    ? weakestSource(...(buckets.length > 0 ? buckets.map((b) => b.usageSource) : [IDLE]))
    : (row?.usageSource ?? IDLE);
  return {
    definition,
    row,
    ended,
    startsAt: bounds.startsAt,
    endsAt: bounds.endsAt,
    consumed,
    reserved,
    allowance,
    usable,
    available: exhausted || outside || free < 0n ? 0n : free,
    stale,
    lastSyncAt,
    reportedAllowance,
    exhaustedAt: exhausted ? stored.exhaustedAt : null,
    exhaustedUntil: exhausted ? stored.exhaustedUntil : null,
    outside,
    usageSource,
    confidence: stale ? 'LOW' : CONFIDENCE[usageSource],
    buckets,
  };
}

/** The label of a window in which nothing was used yet: MuxAI counted nothing. */
const IDLE = 'MEASURED' as const;

function isStale(
  definition: SupplyQuotaDefinition,
  endsAt: Date | null,
  lastSyncAt: Date | null,
  now: Date,
): boolean {
  if (definition.windowKind === 'SUPPLIER_SCHEDULE' && endsAt === null) return true;
  if (!definition.syncExpected) return false;
  if (lastSyncAt === null) return true;
  return now.getTime() - lastSyncAt.getTime() > (definition.staleAfterSeconds ?? 0) * 1_000;
}

export const sum = (values: bigint[]): bigint => values.reduce((total, v) => total + v, 0n);

// ---------------------------------------------------------------- deciding

export interface QuotaRefusal {
  reason: 'capacity' | 'quota_stale' | 'expired';
  limitedBy: QuotaRef;
  resetsAt: Date | null;
}

export function refusalOf(state: QuotaState, amount: bigint): QuotaRefusal | null {
  // A limit that this request does not touch cannot refuse it.
  if (amount === 0n) return null;
  const limitedBy = quotaRef(state.definition);
  if (state.outside === 'OVER') return { reason: 'expired', limitedBy, resetsAt: null };
  if (state.outside === 'NOT_STARTED') {
    return { reason: 'capacity', limitedBy, resetsAt: state.startsAt };
  }
  if (state.stale && state.definition.stalePolicy === 'BLOCK_WHEN_STALE') {
    return { reason: 'quota_stale', limitedBy, resetsAt: null };
  }
  if (amount <= state.available) return null;
  return { reason: 'capacity', limitedBy, resetsAt: freeAgainAt(state, amount) };
}

/** Of several refusals the one that lasts longest; an unknown end lasts longest of all. */
export function longest<T extends { resetsAt: Date | null }>(refusals: T[]): T | undefined {
  const end = (r: T): number => r.resetsAt?.getTime() ?? Infinity;
  return refusals.reduce<T | undefined>((a, b) => (a && end(a) >= end(b) ? a : b), undefined);
}

export function quotaRef(d: SupplyQuotaDefinition): QuotaRef {
  return {
    kind: 'quota',
    definitionId: d.id,
    scope: d.scope,
    scopeId: d.scopeId,
    unit: d.unit,
    windowKind: d.windowKind,
  };
}

/** When enough is free again, as far as known; running requests may free capacity earlier. */
function freeAgainAt(state: QuotaState, amount: bigint): Date | null {
  if (amount > state.usable) return null; // it can never fit
  let free = state.usable - state.consumed - state.reserved;
  if (free >= amount) return state.exhaustedUntil; // only the supplier's word stands against it
  if (!state.definition.renews) return null; // what is used of a bundle does not come back
  let at = state.endsAt;
  if (state.definition.windowKind === 'ROLLING') {
    const { bucketSeconds, windowSeconds } = state.definition;
    for (const bucket of state.buckets) {
      if (free >= amount) break;
      free += bucket.amount;
      at = bucketFreeAt(bucket.startsAt, bucketSeconds ?? 0, windowSeconds ?? 0);
    }
    if (free < amount) at = null; // running requests hold the rest
  }
  const { exhaustedUntil } = state;
  return at && exhaustedUntil && exhaustedUntil > at ? exhaustedUntil : at;
}

/** With the size of the window, which only the operator screens need. */
export interface QuotaWindowDetail extends QuotaWindowView {
  windowSeconds: number | null;
  calendarUnit: SupplyQuotaDefinition['calendarUnit'];
}

export function viewOf(state: QuotaState, now: Date): QuotaWindowDetail {
  const { definition: d } = state;
  const rolling = d.windowKind === 'ROLLING';
  const [oldest] = state.buckets;
  const nextResetAt = rolling
    ? oldest
      ? bucketFreeAt(oldest.startsAt, d.bucketSeconds ?? 0, d.windowSeconds ?? 0)
      : null
    : d.renews
      ? state.endsAt
      : null;
  const windowStart = rolling
    ? new Date(now.getTime() - (d.windowSeconds ?? 0) * 1_000)
    : state.startsAt;
  return {
    definitionId: d.id,
    scope: d.scope,
    scopeId: d.scopeId,
    unit: d.unit,
    windowKind: d.windowKind,
    windowSeconds: d.windowSeconds,
    calendarUnit: d.calendarUnit,
    modelIds: d.modelIds.length > 0 ? d.modelIds : null,
    label: d.label,
    allowance: d.allowance,
    usableAllowance: state.usable,
    consumed: state.consumed,
    reserved: state.reserved,
    available: state.available,
    windowStart: windowStart.toISOString(),
    windowEnd: state.endsAt?.toISOString() ?? null,
    nextResetAt: nextResetAt?.toISOString() ?? null,
    lastSyncAt: state.lastSyncAt?.toISOString() ?? null,
    usageSource: state.usageSource,
    confidence: state.confidence,
    stale: state.stale,
    exhaustedUntil: state.exhaustedUntil?.toISOString() ?? null,
    renews: d.renews,
    overflowMetered: d.overflowMetered,
  };
}

// ---------------------------------------------------------------- changing (definitions locked)

/** The stored current window; closes one that has ended and opens the next. */
export async function openWindow(tx: Tx, state: QuotaState, now: Date): Promise<SupplyQuotaWindow> {
  if (state.row) return state.row;
  if (state.ended) {
    await tx.supplyQuotaWindow.update({ where: { id: state.ended.id }, data: { current: false } });
  }
  state.row = await tx.supplyQuotaWindow.create({
    data: {
      definitionId: state.definition.id,
      startsAt: state.startsAt,
      endsAt: state.endsAt,
      // What is known about the limit, not about its usage, outlives the window.
      lastSyncAt: state.lastSyncAt,
      reportedAllowance: state.reportedAllowance,
      exhaustedAt: state.exhaustedAt,
      exhaustedUntil: state.exhaustedUntil,
      createdAt: now,
    },
  });
  state.ended = null;
  return state.row;
}

/** Adds a hold. The condition repeats the decision, so the database itself refuses an excess. */
export async function hold(tx: Tx, state: QuotaState, amount: bigint, now: Date): Promise<string> {
  const row = await openWindow(tx, state, now);
  if (amount === 0n) return row.id;
  // `reserved` of earlier windows and the buckets of a rolling window are not in this row.
  const elsewhere =
    state.reserved -
    row.reserved +
    (state.definition.windowKind === 'ROLLING' ? state.consumed - row.consumed : 0n);
  const changed = await tx.$executeRaw`
    UPDATE supply_quota_windows SET reserved = reserved + ${amount}
     WHERE id = ${row.id} AND current
       AND consumed + reserved + ${elsewhere} + ${amount} <= ${state.usable}`;
  if (changed !== 1) throw new Error(`quota ${state.definition.id} changed under its lock`);
  return row.id;
}

export async function unhold(tx: Tx, windowId: string, amount: bigint): Promise<void> {
  if (amount === 0n) return;
  await tx.supplyQuotaWindow.update({
    where: { id: windowId },
    data: { reserved: { decrement: amount } },
  });
}

export interface Counted {
  windowId: string;
  bucketAt: Date | null;
}

/** Counts consumption in the window of `now`, also beyond the allowance: usage is never dropped. */
export async function count(
  tx: Tx,
  state: QuotaState,
  amount: bigint,
  source: UsageSource,
  now: Date,
): Promise<Counted> {
  const row = await openWindow(tx, state, now);
  if (state.definition.windowKind === 'ROLLING') {
    const at = bucketAt(now, state.definition.bucketSeconds ?? 1);
    if (amount > 0n) await addToBucket(tx, row.id, at, amount, source);
    return { windowId: row.id, bucketAt: at };
  }
  if (amount > 0n) {
    await tx.supplyQuotaWindow.update({
      where: { id: row.id },
      data: {
        consumed: { increment: amount },
        usageSource: weakestSource(row.usageSource, source),
      },
    });
  }
  return { windowId: row.id, bucketAt: null };
}

async function addToBucket(
  tx: Tx,
  windowId: string,
  startsAt: Date,
  amount: bigint,
  source: UsageSource,
): Promise<void> {
  const key = { windowId_startsAt: { windowId, startsAt } };
  const bucket = await tx.supplyQuotaBucket.findUnique({ where: key });
  if (!bucket) {
    await tx.supplyQuotaBucket.create({
      data: { windowId, startsAt, amount, usageSource: source },
    });
    return;
  }
  await tx.supplyQuotaBucket.update({
    where: key,
    data: {
      amount: { increment: amount },
      usageSource: bucket.amount > 0n ? weakestSource(bucket.usageSource, source) : source,
    },
  });
}

/** Takes back consumption that was counted too high. Never below zero. */
export async function uncount(tx: Tx, counted: Counted, amount: bigint): Promise<void> {
  if (counted.bucketAt) {
    await tx.$executeRaw`
      UPDATE supply_quota_buckets SET amount = GREATEST(amount - ${amount}, 0)
       WHERE window_id = ${counted.windowId} AND starts_at = ${counted.bucketAt}`;
  } else {
    await tx.$executeRaw`
      UPDATE supply_quota_windows SET consumed = GREATEST(consumed - ${amount}, 0)
       WHERE id = ${counted.windowId}`;
  }
}

/** Replaces the figure of the current window by a stronger one. */
export async function replaceConsumed(
  tx: Tx,
  state: QuotaState,
  target: bigint,
  source: UsageSource,
  now: Date,
): Promise<void> {
  const row = await openWindow(tx, state, now);
  if (state.definition.windowKind !== 'ROLLING') {
    await tx.supplyQuotaWindow.update({
      where: { id: row.id },
      data: { consumed: target, usageSource: source },
    });
    return;
  }
  // An increase counts as used now, a decrease leaves the newest usage: both free capacity late.
  let excess = state.consumed - target;
  for (const bucket of state.buckets) {
    const cut = excess <= 0n ? 0n : excess < bucket.amount ? excess : bucket.amount;
    excess -= cut;
    await tx.supplyQuotaBucket.update({
      where: { windowId_startsAt: { windowId: row.id, startsAt: bucket.startsAt } },
      data: { amount: bucket.amount - cut, usageSource: source },
    });
  }
  if (excess < 0n) {
    const at = bucketAt(now, state.definition.bucketSeconds ?? 1);
    await addToBucket(tx, row.id, at, -excess, source);
  }
}
