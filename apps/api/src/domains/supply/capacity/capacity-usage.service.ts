// What went to suppliers in a period, from the engine's own usage events.
import { Injectable } from '@nestjs/common';
import type { SupplyUsageDto, SupplyUsageQuery, UsageSource } from '@muxai/contracts';
import { AppError } from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { confidenceOf, weakestSource } from './quota-state.ts';

const MAX_POINTS = 120;
/** Seconds between two points of the series: 1, 5, 15 minutes, 1, 3, 6 hours, 1, 7 days. */
const STEPS = [60, 300, 900, 3_600, 10_800, 21_600, 86_400, 604_800];
const MAX_PERIOD_DAYS = 731;

interface Row {
  key: string | null;
  requests: string;
  inputTokens: string;
  outputTokens: string;
  unknown: string;
  sources: UsageSource[];
}
type Totals = Omit<Row, 'key'>;

/** An estimate that the real result replaced later no longer counts. */
const COUNTED = Prisma.sql`(e.kind = 'USAGE' OR (e.kind = 'RECOVERED' AND NOT EXISTS (
  SELECT 1 FROM supply_usage_events x WHERE x.reservation_id = e.reservation_id AND x.kind = 'REVERSAL')))`;
const FIGURES = Prisma.sql`
  COALESCE(SUM(e.requests), 0)::text AS requests,
  COALESCE(SUM(e.input_tokens + e.cached_input_tokens + e.cache_write_tokens), 0)::text AS "inputTokens",
  COALESCE(SUM(e.output_tokens), 0)::text AS "outputTokens",
  COUNT(*) FILTER (WHERE e.upper_bound)::text AS unknown,
  COALESCE(array_agg(DISTINCT e.usage_source::text), '{}') AS sources`;

@Injectable()
export class CapacityUsageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
  ) {}

  async report(query: SupplyUsageQuery, now: Date): Promise<SupplyUsageDto> {
    const from = new Date(query.from);
    const to = query.to === undefined ? now : new Date(query.to);
    const seconds = (to.getTime() - from.getTime()) / 1_000;
    if (seconds <= 0 || seconds > MAX_PERIOD_DAYS * 86_400) {
      throw AppError.badRequest(
        'VALIDATION_ERROR',
        'from must be before to, by two years at most',
        {
          field: 'from',
        },
      );
    }
    const step = STEPS.find((s) => seconds / s <= MAX_POINTS) ?? STEPS.at(-1)!;
    const period = Prisma.sql`${COUNTED} AND e.occurred_at >= ${from} AND e.occurred_at < ${to}`;
    const { rows, totals, points } = await this.prisma.client.$transaction(
      async (tx) => ({
        rows: await tx.$queryRaw<Row[]>(this.grouped(query.groupBy, period)),
        totals: await tx.$queryRaw<Totals[]>`
          SELECT ${FIGURES} FROM supply_usage_events e WHERE ${period}`,
        points: await tx.$queryRaw<{ at: Date; requests: string; tokens: string }[]>`
          WITH points AS (
            SELECT generate_series(
              date_bin(make_interval(secs => ${step}::int), ${from}::timestamptz, '2001-01-01T00:00:00Z'),
              ${to}::timestamptz - interval '1 millisecond',
              make_interval(secs => ${step}::int)) AS at)
          SELECT p.at, COALESCE(SUM(e.requests), 0)::text AS requests,
                 COALESCE(SUM(e.input_tokens + e.cached_input_tokens + e.cache_write_tokens
                              + e.output_tokens), 0)::text AS tokens
            FROM points p
            LEFT JOIN supply_usage_events e
              ON e.occurred_at >= p.at AND e.occurred_at < p.at + make_interval(secs => ${step}::int)
             AND ${period}
           GROUP BY p.at ORDER BY p.at`,
      }),
      { isolationLevel: 'RepeatableRead' },
    );
    const { groupBy } = query;
    const named =
      groupBy === 'supplier' ? await this.perSupplier(rows) : await this.labelled(groupBy, rows);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      stepSeconds: step,
      totals: figures(totals[0] ?? NOTHING),
      rows: named.map(({ key, label, ...row }) => ({ key, label, ...figures(row) })),
      series: points.map(({ at, requests, tokens }) => ({
        at: at.toISOString(),
        requests,
        tokens,
      })),
    };
  }

  private grouped(groupBy: SupplyUsageQuery['groupBy'], period: Prisma.Sql): Prisma.Sql {
    // The groups the account belonged to when the capacity was taken, not today's.
    if (groupBy === 'group') {
      return Prisma.sql`
        SELECT g.id AS key, ${FIGURES} FROM supply_usage_events e
          JOIN supply_capacity_reservations r ON r.id = e.reservation_id
          LEFT JOIN LATERAL unnest(r.quota_group_ids) AS g(id) ON true
         WHERE ${period} GROUP BY g.id ORDER BY SUM(e.requests) DESC, g.id`;
    }
    const column = {
      account: Prisma.sql`e.account_id`,
      supplier: Prisma.sql`e.account_id`,
      pool: Prisma.sql`e.pool_id`,
      agreement: Prisma.sql`e.agreement_id`,
      model: Prisma.sql`e.model_id`,
    }[groupBy];
    return Prisma.sql`
      SELECT ${column} AS key, ${FIGURES} FROM supply_usage_events e
       WHERE ${period} GROUP BY 1 ORDER BY SUM(e.requests) DESC, 1`;
  }

  /** The directory names accounts and suppliers; other names belong to the screens that list them. */
  private async labelled(groupBy: SupplyUsageQuery['groupBy'], rows: Row[]) {
    const names = new Map<string | null, string>();
    if (groupBy === 'account' && rows.length > 0) {
      const ids = rows.flatMap(({ key }) => key ?? []);
      for (const account of await this.scopes.directory().accountSummaries(ids)) {
        names.set(account.id, account.displayName);
      }
    }
    return rows.map((row) => ({ ...row, label: names.get(row.key) ?? null }));
  }

  private async perSupplier(rows: Row[]) {
    if (rows.length === 0) return [];
    const ids = rows.flatMap(({ key }) => key ?? []);
    const accounts = new Map(
      (await this.scopes.directory().accountSummaries(ids)).map((a) => [a.id, a] as const),
    );
    const suppliers = new Map<string | null, Row & { label: string | null }>();
    for (const row of rows) {
      const account = accounts.get(row.key ?? '');
      const key = account?.supplierId ?? null;
      const sum = suppliers.get(key) ?? { ...NOTHING, key, label: account?.supplierName ?? null };
      suppliers.set(key, {
        key,
        label: sum.label,
        requests: add(sum.requests, row.requests),
        inputTokens: add(sum.inputTokens, row.inputTokens),
        outputTokens: add(sum.outputTokens, row.outputTokens),
        unknown: add(sum.unknown, row.unknown),
        sources: [...sum.sources, ...row.sources],
      });
    }
    return [...suppliers.values()].sort((a, b) => Number(BigInt(b.requests) - BigInt(a.requests)));
  }
}

const NOTHING: Totals = {
  requests: '0',
  inputTokens: '0',
  outputTokens: '0',
  unknown: '0',
  sources: [],
};
const add = (a: string, b: string): string => (BigInt(a) + BigInt(b)).toString();

function figures({ sources, unknown, ...counts }: Totals) {
  // Nothing was used: that is a count of MuxAI's own, not an estimate.
  const usageSource = sources.length === 0 ? 'MEASURED' : weakestSource(...sources);
  return {
    ...counts,
    unknownUsageAttempts: unknown,
    usageSource,
    confidence: confidenceOf(usageSource),
  };
}
