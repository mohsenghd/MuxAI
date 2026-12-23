// Reports a workspace reads about itself. A MEMBER gets their own usage only; the filter is
// applied here, in the query, and never depends on what the caller asks for.
import { Inject, Injectable } from '@nestjs/common';
import {
  CLOCK,
  DIRECTORY_PORT,
  formatNanoUsd,
  type Clock,
  type CreditAllocationsDto,
  type DirectoryPort,
  type LedgerTransactionType,
  type SessionPrincipal,
  type SubscriptionUsageReportDto,
  type UsageReportDto,
  type UsageReportGroup,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { BudgetsService } from '../budgets/budgets.service.ts';
import { accountId } from '../ledger/accounts.ts';
import { readTokens, TOKEN_SUMS, type TokenRow } from './tokens.ts';
import { reportRange } from './range.ts';

export interface RangeQuery {
  from?: Date | undefined;
  to?: Date | undefined;
}

const KEY: Record<UsageReportGroup, Prisma.Sql> = {
  day: Prisma.sql`to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
  member: Prisma.sql`COALESCE(u.user_id, '')`,
  api_key: Prisma.sql`COALESCE(u.api_key_id, '')`,
  model: Prisma.sql`u.model_id`,
};

interface UsageRow extends TokenRow {
  key: string;
  requests: number;
  walletCharged: string;
  refunded: string;
  allowanceUsed: string;
}

@Injectable()
export class CustomerReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly budgets: BudgetsService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async usage(
    principal: SessionPrincipal,
    query: RangeQuery & { groupBy: UsageReportGroup },
  ): Promise<UsageReportDto> {
    const { groupBy } = query;
    const { from, to } = reportRange(query, this.clock.now());
    const read = (key: Prisma.Sql) => this.prisma.client.$queryRaw<UsageRow[]>`
      SELECT ${key} AS key, COUNT(*)::int AS requests, ${TOKEN_SUMS},
             COALESCE(SUM(u.charged) FILTER (WHERE u.funding::text = 'WALLET'), 0)::text AS "walletCharged",
             COALESCE(SUM(u.refunded), 0)::text AS refunded,
             COALESCE(SUM(u.charged) FILTER (WHERE u.funding::text = 'SUBSCRIPTION'), 0)::text AS "allowanceUsed"
      FROM usage_records u
      WHERE u.workspace_id = ${principal.workspaceId} ${ownOnly(principal)}
        AND u.created_at >= ${from} AND u.created_at < ${to}
      GROUP BY 1
      ORDER BY ${groupBy === 'day' ? Prisma.sql`1` : Prisma.sql`SUM(u.charged) DESC, 1`}`;
    const rows = await read(KEY[groupBy]);
    const names = await this.names(principal.workspaceId, groupBy, rows);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      groupBy,
      totals: totalsOf(rows),
      rows: rows.map((row) => ({
        key: row.key,
        label: names.get(row.key) ?? row.key,
        ...toFigures(row),
      })),
    };
  }

  async subscriptions(
    principal: SessionPrincipal,
    query: RangeQuery,
  ): Promise<SubscriptionUsageReportDto> {
    const { from, to } = reportRange(query, this.clock.now());
    const rows = await this.prisma.client.$queryRaw<
      (TokenRow & {
        subscriptionId: string;
        planName: string;
        seatId: string;
        seatPosition: number;
        periodStart: Date;
        periodEnd: Date;
        limit: bigint;
        userId: string | null;
        requests: number;
        used: string;
      })[]
    >`
      SELECT s.subscription_id AS "subscriptionId", p.name AS "planName", s.id AS "seatId",
             s.position AS "seatPosition", m.period_start AS "periodStart", m.period_end AS "periodEnd",
             m.limit_amount AS "limit", u.user_id AS "userId", COUNT(*)::int AS requests,
             ${TOKEN_SUMS}, SUM(u.charged)::text AS used
      FROM usage_records u
      JOIN reservations r ON r.id = u.reservation_id
      JOIN allowance_meters m ON m.id = r.allowance_meter_id
      JOIN subscription_seats s ON s.id = m.seat_id
      JOIN subscriptions b ON b.id = s.subscription_id
      -- The plan in force in that period; a renewal may have changed it since.
      JOIN plan_versions p ON p.id = COALESCE(
        (SELECT t.plan_version_id FROM subscription_terms t
         WHERE t.subscription_id = b.id AND t.starts_at <= m.period_start AND t.ends_at > m.period_start
         ORDER BY t.created_at DESC LIMIT 1), b.plan_version_id)
      WHERE u.workspace_id = ${principal.workspaceId} ${ownOnly(principal)}
        AND u.funding::text = 'SUBSCRIPTION'
        AND u.created_at >= ${from} AND u.created_at < ${to}
      GROUP BY s.subscription_id, p.name, s.id, s.position, m.id, u.user_id
      ORDER BY m.period_start DESC, s.subscription_id, s.position, u.user_id`;
    const names = await this.userNames(rows.flatMap((row) => row.userId ?? []));
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      totalUsed: formatNanoUsd(rows.reduce((sum, row) => sum + BigInt(row.used), 0n)),
      rows: rows.map((row) => ({
        subscriptionId: row.subscriptionId,
        planName: row.planName,
        seatId: row.seatId,
        seatPosition: row.seatPosition,
        periodStart: row.periodStart.toISOString(),
        periodEnd: row.periodEnd.toISOString(),
        limit: formatNanoUsd(row.limit),
        userId: row.userId,
        userName: row.userId === null ? null : (names.get(row.userId) ?? row.userId),
        requests: row.requests,
        ...readTokens(row),
        used: formatNanoUsd(BigInt(row.used)),
      })),
    };
  }

  async creditAllocations(
    principal: SessionPrincipal,
    query: RangeQuery,
  ): Promise<CreditAllocationsDto> {
    const range = reportRange(query, this.clock.now());
    const period = { from: range.from.toISOString(), to: range.to.toISOString() };
    if (principal.role !== 'ADMIN') {
      const own = await this.budgets.own(principal);
      return { ...period, wallet: null, members: own ? [own] : [] };
    }
    const [wallet, { members }] = await Promise.all([
      this.statement(principal.workspaceId, range.from, range.to),
      this.budgets.list(principal),
    ]);
    return { ...period, wallet, members };
  }

  /** Changes of the wallet by kind, straight from the ledger legs. Holds move nothing in total. */
  private async statement(workspaceId: string, from: Date, to: Date) {
    const accounts = [
      accountId({ wallet: workspaceId, bucket: 'available' }),
      accountId({ wallet: workspaceId, bucket: 'reserved' }),
    ];
    const rows = await this.prisma.client.$queryRaw<
      { before: boolean; type: LedgerTransactionType; amount: string; transactions: number }[]
    >`
      SELECT t.created_at < ${from} AS before,
             CASE WHEN t.type::text <> 'TRANSFER' THEN t.type::text
                  WHEN t.workspace_id = ${workspaceId} THEN 'TRANSFER_OUT'
                  ELSE 'TRANSFER_IN' END AS type,
             SUM(CASE WHEN g.to_account_id = ANY(${accounts}) THEN g.amount ELSE 0 END
               - CASE WHEN g.from_account_id = ANY(${accounts}) THEN g.amount ELSE 0 END)::text AS amount,
             COUNT(DISTINCT t.id)::int AS transactions
      FROM ledger_transactions t JOIN ledger_legs g ON g.transaction_id = t.id
      WHERE t.created_at < ${to}
        AND (g.to_account_id = ANY(${accounts}) OR g.from_account_id = ANY(${accounts}))
      GROUP BY 1, 2 ORDER BY 2`;
    const sum = (list: typeof rows) => list.reduce((total, row) => total + BigInt(row.amount), 0n);
    const opening = sum(rows.filter((row) => row.before));
    const movements = rows.filter((row) => !row.before && BigInt(row.amount) !== 0n);
    return {
      opening: formatNanoUsd(opening),
      closing: formatNanoUsd(opening + sum(movements)),
      movements: movements.map(({ type, amount, transactions }) => ({
        type,
        amount: formatNanoUsd(BigInt(amount)),
        transactions,
      })),
    };
  }

  private async names(
    workspaceId: string,
    groupBy: UsageReportGroup,
    rows: UsageRow[],
  ): Promise<Map<string, string>> {
    const ids = rows.map((row) => row.key).filter((key) => key !== '');
    if (groupBy === 'member') return this.userNames(ids);
    if (groupBy === 'api_key') return this.directory.getApiKeyNames(workspaceId, ids);
    return new Map();
  }

  private async userNames(ids: string[]): Promise<Map<string, string>> {
    const users = await this.directory.getUsers([...new Set(ids)]);
    return new Map(users.map((user) => [user.id, user.name]));
  }
}

const ownOnly = (principal: SessionPrincipal): Prisma.Sql =>
  principal.role === 'ADMIN' ? Prisma.empty : Prisma.sql`AND u.user_id = ${principal.userId}`;

const toFigures = (row: Omit<UsageRow, 'key'>) => ({
  requests: row.requests,
  ...readTokens(row),
  walletCharged: formatNanoUsd(BigInt(row.walletCharged)),
  refunded: formatNanoUsd(BigInt(row.refunded)),
  allowanceUsed: formatNanoUsd(BigInt(row.allowanceUsed)),
});

function totalsOf(rows: UsageRow[]) {
  const sum = (key: Exclude<keyof UsageRow, 'key' | 'requests'>) =>
    rows.reduce((total, row) => total + BigInt(row[key]), 0n).toString();
  return toFigures({
    requests: rows.reduce((total, row) => total + row.requests, 0),
    input: sum('input'),
    cachedInput: sum('cachedInput'),
    cacheWrite: sum('cacheWrite'),
    output: sum('output'),
    walletCharged: sum('walletCharged'),
    refunded: sum('refunded'),
    allowanceUsed: sum('allowanceUsed'),
  });
}
