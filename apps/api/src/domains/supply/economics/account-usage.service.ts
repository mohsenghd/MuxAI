// What supply accounts processed and earned, from usage records and their attempts. Reads only.
import { Injectable } from '@nestjs/common';
import type { NanoUsd } from '@muxai/contracts';
import type { BillableQuantities } from '@muxai/billing';
import { Prisma } from '@muxai/database';
import type { Reader } from './database.ts';

/** Usage of one account by one customer on one model. */
export interface UsageLine {
  accountId: string;
  modelId: string;
  workspaceId: string;
  /** Consumption of every attempt on the account, failed ones included. */
  quantities: BillableQuantities;
  /** Attempts that reached the supplier and left no usable usage figure. */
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
  }
  return total;
}

const count = (key: string) =>
  Prisma.sql`CASE WHEN a.usage->>'source' IN ('provider', 'estimated') THEN (a.usage->>${key})::numeric ELSE 0 END`;
const total = (key: string) => Prisma.sql`COALESCE(SUM(${count(key)}), 0)`;
const millis = (key: string) => Prisma.sql`COALESCE(SUM(round(${count(key)} * 1000)), 0)`;

type Row = Record<keyof BillableQuantities | (typeof AMOUNTS)[number], string> &
  Record<(typeof COUNTS)[number], number> &
  Pick<UsageLine, 'accountId' | 'modelId' | 'workspaceId'>;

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
    const rows = await db.$queryRaw<Row[]>`
      WITH own AS (
        SELECT a.usage_record_id AS id, a.supply_account_id AS account_id,
               COALESCE(SUM(a.supplier_cost), 0) AS own_known, BOOL_OR(a.supplier_cost IS NULL) AS own_open,
               COALESCE(SUM(a.allocated_cost), 0) AS allocated,
               COUNT(*) FILTER (WHERE a.cost_basis::text = 'FIXED_CAPACITY' AND a.allocated_cost IS NULL) AS unallocated,
               COUNT(*) FILTER (WHERE a.cost_basis::text = 'FIXED_CAPACITY' AND a.allocated_cost IS NULL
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
      records AS (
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
      SELECT account_id AS "accountId", model_id AS "modelId", workspace_id AS "workspaceId",
        SUM(input)::text AS "inputTokens", SUM(cached_input)::text AS "cachedInputTokens",
        SUM(cache_write)::text AS "cacheWriteTokens", SUM(output)::text AS "outputTokens",
        SUM(images)::text AS images, SUM(requests)::text AS requests,
        SUM(audio_ms)::text AS "audioMs", SUM(video_ms)::text AS "videoMs",
        SUM(unknown_usage)::int AS "unknownUsage", SUM(estimated_usage)::int AS "estimatedUsage",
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
      FROM records GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
    return rows.map((row) => {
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
  }
}
