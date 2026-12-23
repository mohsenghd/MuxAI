// What was already used in the window a new limit starts in. Replacing a definition is the way to
// change how a limit counts, so it must not forget what MuxAI has used, or what the supplier said.
import { Prisma } from '@muxai/database';
import type { SupplyQuotaDefinition } from '@muxai/database';
import type { Tx } from './database.ts';
import { count, loadStates, openWindow, replaceConsumed, type QuotaState } from './quota-state.ts';
import { amountIn, type Quantities } from './quota-units.ts';

type Row = Quantities & {
  modelId: string;
  estimated: boolean;
  attempts: bigint;
  usedAt: Date;
};

/**
 * Requests still running are counted when they settle, as in every limit defined meanwhile.
 * Returns what the window starts with.
 */
export async function openWithEarlierUsage(
  tx: Tx,
  definition: SupplyQuotaDefinition,
  now: Date,
): Promise<bigint> {
  const load = async (): Promise<QuotaState> => (await loadStates(tx, [definition], now))[0]!;
  const replaced = await replacedLimits(tx, definition, now);
  let state = await load();
  if (definition.windowKind === 'SUPPLIER_SCHEDULE') {
    // The supplier's window began before this definition of it.
    const starts = replaced.map((r) => r.startsAt.getTime());
    state.startsAt = new Date(Math.min(state.startsAt.getTime(), ...starts));
  }
  const rolling = definition.windowKind === 'ROLLING';
  const since = rolling
    ? new Date(now.getTime() - (definition.windowSeconds ?? 0) * 1_000)
    : state.startsAt;
  for (const { modelId, estimated, attempts, usedAt, ...quantities } of await usageSince(
    tx,
    definition,
    since,
  )) {
    let amount = amountIn(definition, quantities, modelId, estimated);
    // Every attempt was rounded up by itself; the sum of a unit with rates is not exact.
    const inexact = hasRates(definition, modelId) && attempts > 1n;
    if (inexact && amount > 0n) amount += attempts - 1n;
    const source = estimated || inexact ? 'ESTIMATED' : 'MEASURED';
    await count(tx, state, amount, source, rolling ? usedAt : now);
  }
  state = await load();
  const highest = replaced.reduce<QuotaState | null>(
    (a, b) => (b.consumed > (a?.consumed ?? state.consumed) ? b : a),
    null,
  );
  if (highest) {
    await openWindow(tx, state, now);
    await replaceConsumed(tx, state, highest.consumed, highest.usageSource, now);
    return highest.consumed;
  }
  return state.consumed;
}

/** The same limit in definitions archived while their window was still open. */
async function replacedLimits(tx: Tx, d: SupplyQuotaDefinition, now: Date): Promise<QuotaState[]> {
  const archived = await tx.supplyQuotaDefinition.findMany({
    where: {
      archivedAt: { not: null },
      scope: d.scope,
      scopeId: d.scopeId,
      unit: d.unit,
      modelIds: { equals: d.modelIds },
      coefficients: { equals: d.coefficients as Prisma.InputJsonValue },
      modelMultipliers: { equals: d.modelMultipliers as Prisma.InputJsonValue },
      windowKind: d.windowKind,
      windowSeconds: d.windowSeconds,
      calendarUnit: d.calendarUnit,
      timeZone: d.timeZone,
      anchorDay: d.anchorDay,
      anchorAt: d.anchorAt,
    },
  });
  return (await loadStates(tx, archived, now)).filter((state) => state.row !== null);
}

/** By model and minute; an estimate that was taken back is not in it. */
function usageSince(tx: Tx, d: SupplyQuotaDefinition, since: Date): Promise<Row[]> {
  const inScope = {
    ACCOUNT: Prisma.sql`e.account_id = ${d.scopeId}`,
    AGREEMENT: Prisma.sql`e.agreement_id = ${d.scopeId}`,
    QUOTA_GROUP: Prisma.sql`EXISTS (SELECT 1 FROM supply_capacity_reservations r
                                     WHERE r.id = e.reservation_id
                                       AND ${d.scopeId} = ANY(r.quota_group_ids))`,
  }[d.scope];
  const sum = (column: string) =>
    Prisma.sql`GREATEST(SUM(${Prisma.raw(column)}), 0)::bigint AS ${Prisma.raw(column)}`;
  const total = (column: string, name: string) =>
    Prisma.sql`SUM(${Prisma.raw(column)})::bigint AS ${Prisma.raw(`"${name}"`)}`;
  return tx.$queryRaw<Row[]>`
    WITH attempts AS (
      SELECT e.reservation_id, e.model_id, MAX(e.occurred_at) AS used_at,
             MIN(e.usage_source) FILTER (WHERE e.kind <> 'REVERSAL') = 'ESTIMATED' AS estimated,
             ${sum('requests')}, ${sum('input_tokens')}, ${sum('cached_input_tokens')},
             ${sum('cache_write_tokens')}, ${sum('output_tokens')}, ${sum('images')},
             ${sum('audio_ms')}, ${sum('video_ms')}
        FROM supply_usage_events e
       WHERE e.occurred_at >= ${since} AND ${inScope}
         AND (${d.modelIds.length} = 0 OR e.model_id = ANY(${d.modelIds}))
       GROUP BY e.reservation_id, e.model_id)
    SELECT model_id AS "modelId", COALESCE(estimated, true) AS estimated, COUNT(*) AS attempts,
           MAX(used_at) AS "usedAt",
           ${total('requests', 'requests')}, ${total('input_tokens', 'inputTokens')},
           ${total('cached_input_tokens', 'cachedInputTokens')},
           ${total('cache_write_tokens', 'cacheWriteTokens')},
           ${total('output_tokens', 'outputTokens')}, ${total('images', 'images')},
           ${total('audio_ms', 'audioMs')}, ${total('video_ms', 'videoMs')}
      FROM attempts
     WHERE requests > 0
     GROUP BY model_id, COALESCE(estimated, true),
              floor(extract(epoch FROM used_at) / ${d.bucketSeconds ?? 2_147_483_647})
     ORDER BY MAX(used_at)`;
}

function hasRates(d: SupplyQuotaDefinition, modelId: string): boolean {
  return (
    Object.keys(d.coefficients as object).length > 0 ||
    modelId in (d.modelMultipliers as Record<string, string>)
  );
}
