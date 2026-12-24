// What supply accounts processed and earned, from usage records and their attempts, and what the
// capacity engine counted that has no such record. Reads only.
import { Injectable } from '@nestjs/common';
import type { NanoUsd, SupplyCapacityComparisonDto } from '@muxai/contracts';
import { withoutPart, type BillableQuantities } from '@muxai/billing';
import { Prisma } from '@muxai/database';
import type { Reader } from './database.ts';

/** Usage of one account by one customer on one model. */
export interface UsageLine {
  accountId: string;
  modelId: string;
  workspaceId: string;
  /** Consumption of every attempt on the account, failed ones included. */
  quantities: BillableQuantities;
  /**
   * Attempts whose usage nobody counted: no usable figure here, known to the capacity engine only,
   * or held there at the most they may have used (of those, what was delivered is a quantity).
   */
  unknownUsage: number;
  estimatedUsage: number;
  /** Paid credit, net of refunds. */
  revenue: NanoUsd;
  promo: NanoUsd;
  subscription: NanoUsd;
  fees: NanoUsd;
  /** Requests whose fee on this account is unknown. */
  pending: number;
  /** Usage at the planning rate it was served with. */
  allocated: NanoUsd;
  /** Fixed-capacity attempts without such a figure. */
  unallocated: number;
  /** Of those, attempts whose usage is known: no planning rate covered them. */
  unrated: number;
  /** Absent = nothing went beyond the prepaid amount. */
  overflow?: OverflowUse;
}

/** Metered use beyond the prepaid amount. */
export interface OverflowUse {
  /** Known to be metered; a part of the quantities of the line. */
  quantities: BillableQuantities;
  /** At the metered rate, and what operators established for splits nobody knew; a part of `fees`. */
  cost: NanoUsd;
  /** Requests whose split nobody has established yet. */
  openCount: number;
  /** The most those may have cost. Exposure: in no total. */
  exposure: NanoUsd;
}

export type UsageTotals = Omit<UsageLine, 'accountId' | 'modelId' | 'workspaceId'>;

const NO_QUANTITIES: BillableQuantities = {
  inputTokens: 0n,
  cachedInputTokens: 0n,
  cacheWriteTokens: 0n,
  outputTokens: 0n,
  images: 0n,
  audioMs: 0n,
  videoMs: 0n,
  requests: 0n,
};
const DIMENSIONS = Object.keys(NO_QUANTITIES) as (keyof BillableQuantities)[];
const COUNTS = ['unknownUsage', 'estimatedUsage', 'pending', 'unallocated', 'unrated'] as const;
const AMOUNTS = ['revenue', 'promo', 'subscription', 'fees', 'allocated'] as const;

const addOverflow = (a: OverflowUse | undefined, b: OverflowUse): OverflowUse => {
  const quantities = { ...b.quantities };
  if (a) for (const key of DIMENSIONS) quantities[key] += a.quantities[key];
  return {
    quantities,
    cost: (a?.cost ?? 0n) + b.cost,
    openCount: (a?.openCount ?? 0) + b.openCount,
    exposure: (a?.exposure ?? 0n) + b.exposure,
  };
};

/** What was taken from the prepaid amount. A split that is still open counts here in full. */
export const prepaidQuantities = ({ quantities, overflow }: UsageTotals): BillableQuantities =>
  (overflow && withoutPart(quantities, overflow.quantities)) ?? quantities;

export function sumUsage(lines: readonly UsageTotals[]): UsageTotals {
  const total: UsageTotals = {
    quantities: { ...NO_QUANTITIES },
    unknownUsage: 0,
    estimatedUsage: 0,
    revenue: 0n,
    promo: 0n,
    subscription: 0n,
    fees: 0n,
    pending: 0,
    allocated: 0n,
    unallocated: 0,
    unrated: 0,
  };
  for (const line of lines) {
    for (const key of DIMENSIONS) total.quantities[key] += line.quantities[key];
    for (const key of COUNTS) total[key] += line[key];
    for (const key of AMOUNTS) total[key] += line[key];
    if (line.overflow) total.overflow = addOverflow(total.overflow, line.overflow);
  }
  return total;
}

const count = (key: string) =>
  Prisma.sql`CASE WHEN a.usage->>'source' IN ('provider', 'estimated') THEN (a.usage->>${key})::numeric ELSE 0 END`;
const total = (key: string) => Prisma.sql`COALESCE(SUM(${count(key)}), 0)`;
const millis = (key: string) => Prisma.sql`COALESCE(SUM(round(${count(key)} * 1000)), 0)`;

/** What the engine counts today: an estimate that was replaced later no longer does. */
const COUNTED = Prisma.sql`(e.kind = 'USAGE' OR (e.kind = 'RECOVERED' AND NOT EXISTS (
  SELECT 1 FROM supply_usage_events x WHERE x.reservation_id = e.reservation_id AND x.kind = 'REVERSAL')))`;
/** When billing recorded the attempts of the event's request on its account; NULL = it did not. */
const RECORDED_AT = Prisma.sql`(
  SELECT MIN(u.created_at) FROM usage_records u JOIN usage_attempts a ON a.usage_record_id = u.id
  WHERE u.request_id = e.request_id AND a.supply_account_id = e.account_id)`;

type Unrecorded = Pick<UsageLine, 'accountId' | 'modelId' | 'workspaceId'> & { attempts: number };
type Row = Record<keyof BillableQuantities | (typeof AMOUNTS)[number], string> &
  Record<(typeof COUNTS)[number], number> &
  Pick<UsageLine, 'accountId' | 'modelId' | 'workspaceId'>;

type OverflowRow = Record<keyof BillableQuantities | 'cost' | 'exposure', string> &
  Pick<UsageLine, 'accountId' | 'modelId' | 'workspaceId'> & { openCount: number };

@Injectable()
export class AccountUsageService {
  /**
   * Revenue belongs to the account whose attempt served the request (or failed it last), usage and
   * fees to each account that caused them. A cost an operator stated later goes to the attempt that
   * was open, as in the financial report. `accountIds` null = every account; `to` is exclusive.
   */
  async lines(
    db: Reader,
    accountIds: readonly string[] | null,
    from: Date,
    to: Date,
  ): Promise<UsageLine[]> {
    if (from >= to || accountIds?.length === 0) return [];
    const only = accountIds
      ? Prisma.sql`AND a.supply_account_id = ANY(${[...accountIds]})`
      : Prisma.empty;
    // A month can hold hundreds of thousands of requests. `records` is materialized: inlined, its
    // subqueries run again for every use of a column. `upper_bounds` is added per line of the result,
    // not joined per request: a planner that expects few rows would compute it anew for each one.
    const rows = await db.$queryRaw<Row[]>`
      WITH own AS (
        SELECT a.usage_record_id AS id, a.supply_account_id AS account_id,
               COALESCE(SUM(a.supplier_cost), 0) AS own_known, BOOL_OR(a.supplier_cost IS NULL) AS own_open,
               COALESCE(SUM(a.allocated_cost), 0) AS allocated,
               COUNT(*) FILTER (WHERE a.cost_basis::text = 'FIXED_CAPACITY' AND a.allocated_cost IS NULL) AS unallocated,
               COUNT(*) FILTER (WHERE a.cost_basis::text = 'FIXED_CAPACITY' AND a.allocated_cost IS NULL
                                  AND a.overflow_split IS DISTINCT FROM 'UNKNOWN'
                                  AND a.usage->>'source' IN ('provider', 'estimated')) AS unrated,
               COUNT(*) FILTER (WHERE a.reached_provider AND a.result <> 'rate_limited'
                                  AND COALESCE(a.usage->>'source', 'unknown') = 'unknown') AS unknown_usage,
               COUNT(*) FILTER (WHERE a.usage->>'source' = 'estimated') AS estimated_usage,
               ${total('inputTokens')} AS input, ${total('cachedInputTokens')} AS cached_input,
               ${total('cacheWriteTokens')} AS cache_write, ${total('outputTokens')} AS output,
               ${total('images')} AS images, ${total('requests')} AS requests,
               ${millis('audioSeconds')} AS audio_ms, ${millis('videoSeconds')} AS video_ms
        FROM usage_attempts a JOIN usage_records u ON u.id = a.usage_record_id
        WHERE a.supply_account_id IS NOT NULL ${only} AND u.created_at >= ${from} AND u.created_at < ${to}
        GROUP BY 1, 2
      ),
      -- The caller hung up, for example: billing has what was delivered, nobody knows the rest.
      -- Of the unknown and the upper-bound attempts of a request the greater number counts.
      upper_bounds AS MATERIALIZED (
        SELECT account_id, model_id, workspace_id, SUM(GREATEST(attempts - unknown_usage, 0)) AS surplus
        FROM (
          SELECT own.id, own.account_id, own.unknown_usage, u.model_id, u.workspace_id, COUNT(*) AS attempts
          FROM own JOIN usage_records u ON u.id = own.id
          JOIN supply_capacity_reservations r ON r.request_id = u.request_id
          JOIN supply_usage_events e ON e.reservation_id = r.id AND e.account_id = own.account_id
          WHERE e.upper_bound AND ${COUNTED}
          GROUP BY 1, 2, 3, 4, 5
        ) AS bounded
        GROUP BY 1, 2, 3
      ),
      records AS MATERIALIZED (
        SELECT own.*, u.model_id, u.workspace_id, u.funding::text AS funding, u.supplier_cost,
               u.charged, u.refunded, u.charged_paid, u.refunded_paid, u.charged_promo,
               COALESCE((SELECT SUM(a.supplier_cost) FROM usage_attempts a
                         WHERE a.usage_record_id = u.id), 0) AS known,
               (SELECT a.supply_account_id IS NOT DISTINCT FROM own.account_id FROM usage_attempts a
                WHERE a.usage_record_id = u.id
                ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1) AS served,
               (SELECT a.supply_account_id IS NOT DISTINCT FROM own.account_id FROM usage_attempts a
                WHERE a.usage_record_id = u.id AND a.supplier_cost IS NULL
                ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1) AS holds_open
        FROM own JOIN usage_records u ON u.id = own.id
      )
      SELECT totals.*, (unknown_attempts + COALESCE(b.surplus, 0))::int AS "unknownUsage" FROM (
      SELECT account_id AS "accountId", model_id AS "modelId", workspace_id AS "workspaceId",
        SUM(input)::text AS "inputTokens", SUM(cached_input)::text AS "cachedInputTokens",
        SUM(cache_write)::text AS "cacheWriteTokens", SUM(output)::text AS "outputTokens",
        SUM(images)::text AS images, SUM(requests)::text AS requests,
        SUM(audio_ms)::text AS "audioMs", SUM(video_ms)::text AS "videoMs",
        SUM(unknown_usage) AS unknown_attempts, SUM(estimated_usage)::int AS "estimatedUsage",
        COALESCE(SUM(charged_paid - refunded_paid) FILTER (WHERE served), 0)::text AS revenue,
        COALESCE(SUM(charged_promo - (refunded - refunded_paid))
          FILTER (WHERE served AND funding = 'WALLET'), 0)::text AS promo,
        COALESCE(SUM(charged - refunded)
          FILTER (WHERE served AND funding = 'SUBSCRIPTION'), 0)::text AS subscription,
        COALESCE(SUM(CASE
          WHEN supplier_cost IS NULL THEN own_known
          WHEN supplier_cost >= known THEN
            own_known + CASE WHEN COALESCE(holds_open, served) THEN supplier_cost - known ELSE 0 END
          WHEN served THEN supplier_cost
          ELSE 0 END), 0)::text AS fees,
        (COUNT(*) FILTER (WHERE supplier_cost IS NULL AND own_open))::int AS pending,
        SUM(allocated)::text AS allocated, SUM(unallocated)::int AS unallocated,
        SUM(unrated)::int AS unrated
      FROM records GROUP BY 1, 2, 3
      ) AS totals
      LEFT JOIN upper_bounds b ON b.account_id = "accountId" AND b.model_id = "modelId"
        AND b.workspace_id = "workspaceId"
      ORDER BY 1, 2, 3`;
    const lines = rows.map((row): UsageLine => {
      const quantities = { ...NO_QUANTITIES };
      for (const key of DIMENSIONS) quantities[key] = BigInt(row[key]);
      return {
        accountId: row.accountId,
        modelId: row.modelId,
        workspaceId: row.workspaceId,
        quantities,
        unknownUsage: row.unknownUsage,
        estimatedUsage: row.estimatedUsage,
        revenue: BigInt(row.revenue),
        promo: BigInt(row.promo),
        subscription: BigInt(row.subscription),
        fees: BigInt(row.fees),
        pending: row.pending,
        allocated: BigInt(row.allocated),
        unallocated: row.unallocated,
        unrated: row.unrated,
      };
    });
    for (const { accountId, modelId, workspaceId, overflow } of await this.overflow(
      db,
      accountIds,
      from,
      to,
    )) {
      const line = lines.find(
        (l) => l.accountId === accountId && l.modelId === modelId && l.workspaceId === workspaceId,
      );
      if (line) line.overflow = overflow;
    }
    for (const { attempts, ...key } of await this.unrecorded(db, accountIds, from, to)) {
      const line = lines.find(
        ({ accountId, modelId, workspaceId }) =>
          accountId === key.accountId && modelId === key.modelId && workspaceId === key.workspaceId,
      );
      if (line) line.unknownUsage += attempts;
      else lines.push({ ...key, ...sumUsage([]), unknownUsage: attempts });
    }
    return lines;
  }

  /** What went beyond the prepaid amounts, per account, model and customer. */
  private async overflow(
    db: Reader,
    accountIds: readonly string[] | null,
    from: Date,
    to: Date,
  ): Promise<
    (Pick<UsageLine, 'accountId' | 'modelId' | 'workspaceId'> & { overflow: OverflowUse })[]
  > {
    const only = accountIds
      ? Prisma.sql`AND a.supply_account_id = ANY(${[...accountIds]})`
      : Prisma.empty;
    const beyond = (key: string) =>
      Prisma.sql`COALESCE(SUM((a.overflow_usage->>${key})::numeric), 0)::text`;
    const beyondMs = (key: string) =>
      Prisma.sql`COALESCE(SUM(round((a.overflow_usage->>${key})::numeric * 1000)), 0)::text`;
    // An operator who states the cost of a request closes its open split.
    const open = Prisma.sql`a.overflow_split = 'UNKNOWN' AND a.overflow_resolved_cost IS NULL`;
    const rows = await db.$queryRaw<OverflowRow[]>`
      SELECT a.supply_account_id AS "accountId", u.model_id AS "modelId", u.workspace_id AS "workspaceId",
             ${beyond('inputTokens')} AS "inputTokens",
             ${beyond('cachedInputTokens')} AS "cachedInputTokens",
             ${beyond('cacheWriteTokens')} AS "cacheWriteTokens",
             ${beyond('outputTokens')} AS "outputTokens", ${beyond('images')} AS images,
             ${beyond('requests')} AS requests, ${beyondMs('audioSeconds')} AS "audioMs",
             ${beyondMs('videoSeconds')} AS "videoMs",
             COALESCE(SUM(COALESCE(a.overflow_cost, a.overflow_resolved_cost)), 0)::text AS cost,
             (COUNT(DISTINCT u.id) FILTER (WHERE ${open}))::int AS "openCount",
             COALESCE(SUM(a.overflow_exposure) FILTER (WHERE ${open}), 0)::text AS exposure
      FROM usage_attempts a JOIN usage_records u ON u.id = a.usage_record_id
      WHERE a.overflow_split IN ('KNOWN', 'UNKNOWN') ${only}
        AND a.supply_account_id IS NOT NULL AND u.created_at >= ${from} AND u.created_at < ${to}
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
    return rows.map((row) => {
      const quantities = { ...NO_QUANTITIES };
      for (const key of DIMENSIONS) quantities[key] = BigInt(row[key]);
      return {
        accountId: row.accountId,
        modelId: row.modelId,
        workspaceId: row.workspaceId,
        overflow: {
          quantities,
          cost: BigInt(row.cost),
          openCount: row.openCount,
          exposure: BigInt(row.exposure),
        },
      };
    });
  }

  /**
   * Attempts the capacity engine counted without a usage record behind them: the process died before
   * billing heard of the request, or an operator closed its hold. Nothing was earned with them.
   */
  private unrecorded(
    db: Reader,
    accountIds: readonly string[] | null,
    from: Date,
    to: Date,
  ): Promise<Unrecorded[]> {
    return db.$queryRaw<Unrecorded[]>`
      SELECT e.account_id AS "accountId", e.model_id AS "modelId", e.workspace_id AS "workspaceId",
             COUNT(*)::int AS attempts
      FROM supply_usage_events e
      WHERE ${COUNTED} AND e.occurred_at >= ${from} AND e.occurred_at < ${to}
        ${eventsOf(accountIds)} AND ${RECORDED_AT} IS NULL
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
  }

  /** Every known reason why these figures and those of the capacity engine differ. */
  async capacityComparison(
    db: Reader,
    accountIds: readonly string[] | null,
    from: Date,
    to: Date,
  ): Promise<SupplyCapacityComparisonDto> {
    const only = accountIds
      ? Prisma.sql`AND a.supply_account_id = ANY(${[...accountIds]})`
      : Prisma.empty;
    const [row] = await db.$queryRaw<SupplyCapacityComparisonDto[]>`
      WITH counted AS (
        SELECT e.request_id, e.upper_bound, ${RECORDED_AT} AS recorded_at,
               e.input_tokens + e.cached_input_tokens + e.cache_write_tokens + e.output_tokens AS tokens
        FROM supply_usage_events e
        WHERE ${COUNTED} AND e.occurred_at >= ${from} AND e.occurred_at < ${to} ${eventsOf(accountIds)}
      ),
      recorded AS (
        SELECT u.request_id, a.supply_account_id AS account_id
        FROM usage_attempts a JOIN usage_records u ON u.id = a.usage_record_id
        WHERE a.supply_account_id IS NOT NULL ${only} AND u.created_at >= ${from} AND u.created_at < ${to}
        GROUP BY 1, 2
      )
      SELECT
        (SELECT COUNT(*) FROM counted WHERE recorded_at IS NULL)::int AS "unrecordedAttempts",
        (SELECT COALESCE(SUM(tokens), 0) FROM counted
          WHERE recorded_at IS NULL AND NOT upper_bound)::text AS "unrecordedTokens",
        (SELECT COUNT(*) FROM counted WHERE upper_bound)::int AS "upperBoundAttempts",
        (SELECT COUNT(*) FROM reservations r
          WHERE r.status = 'RECONCILE' AND r.request_id IN (
            SELECT request_id FROM counted UNION SELECT request_id FROM recorded))::int AS "parkedHolds",
        (SELECT COUNT(DISTINCT e.reservation_id)
          FROM supply_usage_events e JOIN supply_capacity_reservations r ON r.id = e.reservation_id
          WHERE r.state_reason = 'RESOLVED_BY_OPERATOR'
            AND e.occurred_at >= ${from} AND e.occurred_at < ${to} ${eventsOf(accountIds)}
        )::int AS "operatorCorrections",
        ((SELECT COUNT(*) FROM counted WHERE recorded_at < ${from} OR recorded_at >= ${to})
          + (SELECT COUNT(*) FROM recorded r JOIN supply_usage_events e
               ON e.request_id = r.request_id AND e.account_id = r.account_id
              WHERE ${COUNTED} AND (e.occurred_at < ${from} OR e.occurred_at >= ${to})))::int
          AS "acrossRangeEdge"`;
    if (!row) throw new Error('an aggregate without a row');
    return row;
  }
}

const eventsOf = (accountIds: readonly string[] | null) =>
  accountIds ? Prisma.sql`AND e.account_id = ANY(${[...accountIds]})` : Prisma.empty;
