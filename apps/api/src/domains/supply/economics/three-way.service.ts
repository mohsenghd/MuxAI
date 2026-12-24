// One supply account over one period from three sides that are computed without each other: the
// journal (customer ledger, expense book), the customer charges (usage records) and the seller's own
// evidence (quota and balance reports, or a figure an operator confirmed). Every difference is
// listed; none is netted away, corrected or hidden. Operators only. Reads only.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  formatNanoUsd,
  type Clock,
  type NanoUsd,
  type QuotaUnit,
  type SupplyAccountSummary,
  type SupplyThreeWayDto,
  type SupplyThreeWayQuery,
} from '@muxai/contracts';
import {
  balanceMovement,
  fixedExpenseBefore,
  incrementalExpenseBefore,
  usdBalanceToNano,
} from '@muxai/billing';
import { PrismaService } from '../../../common/prisma.service.ts';
import { amountIn } from '../capacity/quota-units.ts';
import { AccountUsageService, prepaidQuantities, sumUsage } from './account-usage.service.ts';
import type { Tx } from './database.ts';
import { SupplyFiguresService } from './figures.ts';
import { NET_REVENUE } from './procurement-reconciliation.service.ts';
import { SellerBalancesService } from './seller-balances.service.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

const LISTED = 100;
const plus1 = (date: Date) => new Date(date.getTime() + 1);

type Revenue = SupplyThreeWayDto['revenue'];
type Overflow = SupplyThreeWayDto['cost']['overflow'];
type UsageRow = SupplyThreeWayDto['usage'][number];
type BalanceRow = SupplyThreeWayDto['balance'][number];
type Missing = SupplyThreeWayDto['missing'][number];

interface Period {
  accountId: string;
  from: Date;
  to: Date;
}

@Injectable()
export class ThreeWayService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: SupplyDirectoryLookup,
    private readonly usageLines: AccountUsageService,
    private readonly figures: SupplyFiguresService,
    private readonly balances: SellerBalancesService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async forAccount(accountId: string, query: SupplyThreeWayQuery): Promise<SupplyThreeWayDto> {
    const { from, to } = this.figures.range(query);
    const account = await this.directory.account(accountId);
    if (!account) throw AppError.notFound('Supply account not found');
    const period = { accountId, from, to };
    // One snapshot: a request settled meanwhile is on both sides or on neither.
    return this.prisma.client.$transaction(
      async (tx) => {
        const revenue = await this.revenue(tx, period);
        const cost = await this.cost(tx, period);
        const usage = await this.usage(tx, account, period);
        const balance = await this.balance(tx, period);
        const missing: Missing[] = [];
        if (usage.length === 0) missing.push('NO_QUOTA');
        if (usage.some((row) => row.evidence === 'NONE')) missing.push('NO_USAGE_EVIDENCE');
        if (balance.some((row) => row.status !== 'COMPARED'))
          missing.push('BALANCE_NOT_COMPARABLE');
        if (cost.pendingRequests > 0 || cost.overflow.openRequests > 0)
          missing.push('COST_PENDING');
        const differs =
          revenue.differingCount > 0 ||
          cost.overflow.differingCount > 0 ||
          usage.some((row) => row.difference !== null && row.difference !== '0') ||
          balance.some((row) => row.difference !== null && row.difference !== formatNanoUsd(0n));
        return {
          accountId,
          accountName: account.displayName,
          from: from.toISOString(),
          to: to.toISOString(),
          checkedAt: this.clock.now().toISOString(),
          state: differs ? 'DIFFERENCES' : missing.length > 0 ? 'INCOMPLETE' : 'AGREED',
          revenue,
          cost,
          usage,
          balance,
          missing,
        };
      },
      { isolationLevel: 'RepeatableRead', timeout: 60_000 },
    );
  }

  /**
   * The requests are those whose serving attempt used the account, and those the account worked for
   * that have no usage record: money the ledger collected for one of them has no charge beside it.
   */
  private async revenue(tx: Tx, { accountId, from, to }: Period): Promise<Revenue> {
    const rows = await tx.$queryRaw<
      { requestId: string; journal: string; charged: string; paid: string }[]
    >`
      SELECT u.request_id AS "requestId", ${NET_REVENUE}::text AS journal,
             (u.charged - u.refunded)::text AS charged,
             (u.charged_paid - u.refunded_paid)::text AS paid
      FROM usage_records u
      WHERE u.created_at >= ${from} AND u.created_at < ${to} AND u.funding::text = 'WALLET'
        AND EXISTS (SELECT 1 FROM usage_attempts a
                    WHERE a.usage_record_id = u.id AND a.supply_account_id = ${accountId})
        AND (SELECT a.supply_account_id FROM usage_attempts a WHERE a.usage_record_id = u.id
             ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1) = ${accountId}
      UNION ALL
      SELECT u.request_id, ${NET_REVENUE}::text, '0', '0'
      FROM (SELECT DISTINCT request_id FROM supply_capacity_reservations
            WHERE account_id = ${accountId} AND created_at >= ${from} AND created_at < ${to}) u
      WHERE NOT EXISTS (SELECT 1 FROM usage_records x WHERE x.request_id = u.request_id)
        AND ${NET_REVENUE} <> 0
      ORDER BY 1`;
    let [journal, charges, paid] = [0n, 0n, 0n];
    const differing: Revenue['differing'] = [];
    for (const row of rows) {
      const [posted, charged] = [BigInt(row.journal), BigInt(row.charged)];
      journal += posted;
      charges += charged;
      paid += BigInt(row.paid);
      if (posted !== charged) {
        differing.push({
          requestId: row.requestId,
          journal: formatNanoUsd(posted),
          charged: formatNanoUsd(charged),
        });
      }
    }
    return {
      journal: formatNanoUsd(journal),
      charges: formatNanoUsd(charges),
      difference: formatNanoUsd(journal - charges),
      paid: formatNanoUsd(paid),
      requests: rows.length,
      differing: differing.slice(0, LISTED),
      differingCount: differing.length,
    };
  }

  private async cost(tx: Tx, period: Period): Promise<SupplyThreeWayDto['cost']> {
    const { accountId, from, to } = period;
    const entries = await tx.supplyExpense.findMany({ where: { accountId } });
    const usage = sumUsage(await this.usageLines.lines(tx, [accountId], from, to));
    const between = (before: typeof fixedExpenseBefore) =>
      before(entries, to) - before(entries, from);
    return {
      recognizedFixed: formatNanoUsd(between(fixedExpenseBefore)),
      invoicedUsage: formatNanoUsd(between(incrementalExpenseBefore)),
      bookedUsage: formatNanoUsd(usage.fees),
      pendingRequests: usage.pending,
      overflow: await this.overflow(tx, period, {
        openRequests: usage.overflow?.openCount ?? 0,
        openExposure: formatNanoUsd(usage.overflow?.exposure ?? 0n),
      }),
    };
  }

  /**
   * Request by request: booked by billing, and counted against the cap by the capacity engine. A split
   * that is open on both sides is zero on both, and is in the open figures.
   */
  private async overflow(
    tx: Tx,
    { accountId, from, to }: Period,
    open: Pick<Overflow, 'openRequests' | 'openExposure'>,
  ): Promise<Overflow> {
    const rows = await tx.$queryRaw<{ requestId: string; booked: string; engine: string }[]>`
      WITH booked AS (
        SELECT u.request_id, SUM(COALESCE(a.overflow_cost, a.overflow_resolved_cost)) AS cost
        FROM usage_attempts a JOIN usage_records u ON u.id = a.usage_record_id
        WHERE a.supply_account_id = ${accountId} AND a.overflow_split IN ('KNOWN', 'UNKNOWN')
        GROUP BY 1
      ),
      engine AS (
        SELECT r.request_id, SUM(o.cost) AS cost
        FROM supply_overflow_usages o JOIN supply_capacity_reservations r ON r.id = o.reservation_id
        WHERE o.account_id = ${accountId} AND o.split::text IN ('KNOWN', 'UNKNOWN')
        GROUP BY 1
      )
      SELECT COALESCE(b.request_id, e.request_id) AS "requestId", COALESCE(b.cost, 0)::text AS booked,
             COALESCE(e.cost, 0)::text AS engine
      FROM booked b FULL OUTER JOIN engine e ON e.request_id = b.request_id
      WHERE EXISTS (SELECT 1 FROM usage_records u WHERE u.request_id = COALESCE(b.request_id, e.request_id)
                    AND u.created_at >= ${from} AND u.created_at < ${to})
      ORDER BY 1`;
    let [booked, engine] = [0n, 0n];
    const differing: Overflow['differing'] = [];
    for (const row of rows) {
      const [own, counted] = [BigInt(row.booked), BigInt(row.engine)];
      booked += own;
      engine += counted;
      if (own !== counted) {
        differing.push({
          requestId: row.requestId,
          booked: formatNanoUsd(own),
          engine: formatNanoUsd(counted),
        });
      }
    }
    return {
      booked: formatNanoUsd(booked),
      engine: formatNanoUsd(engine),
      difference: formatNanoUsd(engine - booked),
      differing: differing.slice(0, LISTED),
      differingCount: differing.length,
      ...open,
    };
  }

  /** The last figure of the seller, or of an operator, for each window with one in the period. */
  private async usage(tx: Tx, account: SupplyAccountSummary, period: Period): Promise<UsageRow[]> {
    const { accountId, from, to } = period;
    const definitions = await tx.supplyQuotaDefinition.findMany({
      where: {
        archivedAt: null,
        OR: [
          { scope: 'ACCOUNT', scopeId: accountId },
          { scope: 'AGREEMENT', scopeId: account.agreementId },
          { scope: 'QUOTA_GROUP', scopeId: { in: account.quotaGroupIds } },
        ],
      },
      orderBy: { id: 'asc' },
    });
    const evidence = await tx.$queryRaw<
      {
        definitionId: string;
        startsAt: Date;
        consumed: bigint;
        source: 'SUPPLIER_REPORTED' | 'MANUALLY_CONFIRMED';
        reportedAt: Date;
      }[]
    >`
      SELECT DISTINCT ON (s.definition_id, s.window_id)
             s.definition_id AS "definitionId", w.starts_at AS "startsAt", s.consumed,
             s.usage_source::text AS source, s.reported_at AS "reportedAt"
      FROM supply_quota_snapshots s JOIN supply_quota_windows w ON w.id = s.window_id
      WHERE s.definition_id = ANY(${definitions.map(({ id }) => id)}) AND s.consumed IS NOT NULL
        AND s.usage_source::text IN ('SUPPLIER_REPORTED', 'MANUALLY_CONFIRMED')
        AND s.outcome::text <> 'OUTDATED'
        AND s.reported_at >= ${from} AND s.reported_at < ${to} AND s.reported_at >= w.starts_at
      ORDER BY 1, s.window_id, s.reported_at DESC, s.id DESC`;
    const rows: UsageRow[] = [];
    for (const definition of definitions) {
      const members = await this.under(tx, definition.id, accountId);
      const own = evidence.filter((row) => row.definitionId === definition.id);
      const compared = own.map(({ startsAt, reportedAt, consumed, source }) => ({
        // A rolling window looks back from the moment of the report.
        start:
          definition.windowSeconds !== null && definition.windowKind === 'ROLLING'
            ? new Date(reportedAt.getTime() - definition.windowSeconds * 1000)
            : startsAt,
        end: plus1(reportedAt),
        shown: reportedAt,
        consumed,
        source,
      }));
      for (const window of compared.length > 0
        ? compared
        : [{ start: from, end: to, shown: to, consumed: null, source: 'NONE' as const }]) {
        const lines = (await this.usageLines.lines(tx, members, window.start, window.end)).filter(
          ({ modelId }) =>
            definition.modelIds.length === 0 || definition.modelIds.includes(modelId),
        );
        const counted = lines.reduce(
          (sum, line) => sum + amountIn(definition, prepaidQuantities(line), line.modelId, false),
          0n,
        );
        rows.push({
          definitionId: definition.id,
          label: definition.label,
          unit: definition.unit as QuotaUnit,
          evidence: window.source,
          from: window.start.toISOString(),
          to: window.shown.toISOString(),
          counted: counted.toString(),
          reported: window.consumed?.toString() ?? null,
          difference: window.consumed === null ? null : (window.consumed - counted).toString(),
          unknownUsageAttempts: sumUsage(lines).unknownUsage,
        });
      }
    }
    return rows;
  }

  /** Every account that ever drew on the quota: the seller's figure covers all of them. */
  private async under(tx: Tx, definitionId: string, accountId: string): Promise<string[]> {
    const rows = await tx.$queryRaw<{ accountId: string }[]>`
      SELECT DISTINCT r.account_id AS "accountId"
      FROM supply_capacity_reservation_holds h
      JOIN supply_capacity_reservations r ON r.id = h.reservation_id
      WHERE h.definition_id = ${definitionId}`;
    return [...new Set([accountId, ...rows.map((row) => row.accountId)])];
  }

  private async balance(tx: Tx, { accountId, from, to }: Period): Promise<BalanceRow[]> {
    const rows: BalanceRow[] = [];
    for (const reported of await this.balances.totals(tx, accountId, from, to)) {
      const movement = balanceMovement(reported.totals);
      if (!movement) continue;
      const booked: NanoUsd = sumUsage(
        await this.usageLines.lines(tx, [accountId], reported.from, reported.to),
      ).fees;
      const status =
        reported.currency !== 'USD'
          ? 'OTHER_CURRENCY'
          : movement.increase === '0'
            ? 'COMPARED'
            : 'TOPPED_UP';
      rows.push({
        currency: reported.currency,
        from: reported.from.toISOString(),
        to: reported.to.toISOString(),
        ...movement,
        booked: formatNanoUsd(booked),
        status,
        difference:
          status === 'COMPARED'
            ? formatNanoUsd(usdBalanceToNano(movement.decrease) - booked)
            : null,
      });
    }
    return rows;
  }
}
