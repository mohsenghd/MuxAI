// Balances as sellers report them: decimal text in the seller's currency from the wire to the screen.
// Nothing is converted, nothing becomes a number, and no balance is an expense or a quota.
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppError, CLOCK, type Clock, type SupplierBalanceReport } from '@muxai/contracts';
import { isBalanceAmount } from '@muxai/billing';
import type { SupplyBalanceLine, SupplyBalanceSnapshot } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { SupplyBalancePort } from './balance-port.ts';
import type { Reader, Tx } from './database.ts';

const newestFirst = [{ reportedAt: 'desc' as const }];

export interface ReportedTotals {
  currency: string;
  /** Oldest first. */
  totals: string[];
  from: Date;
  to: Date;
}

@Injectable()
export class SellerBalancesService implements SupplyBalancePort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async record(
    accountId: string,
    report: SupplierBalanceReport,
    options: { transaction?: unknown } = {},
  ): Promise<{ recorded: boolean }> {
    const reportedAt = new Date(report.reportedAt);
    assertReport(report, reportedAt);
    const write = async (tx: Tx) => {
      const id = randomUUID();
      const { count } = await tx.supplyBalanceSnapshot.createMany({
        data: {
          id,
          accountId,
          reportedAt,
          receivedAt: this.clock.now(),
          available: report.available,
        },
        skipDuplicates: true,
      });
      if (count === 0) return { recorded: false };
      await tx.supplyBalanceLine.createMany({
        data: report.balances.map(({ currency, total, granted, toppedUp }) => ({
          snapshotId: id,
          currency,
          total,
          granted,
          toppedUp,
        })),
      });
      return { recorded: true };
    };
    return options.transaction
      ? write(options.transaction as Tx)
      : this.prisma.client.$transaction(write);
  }

  async latest(
    accountIds: readonly string[],
    options: { transaction?: unknown } = {},
  ): Promise<Map<string, SupplierBalanceReport>> {
    if (accountIds.length === 0) return new Map();
    const db = (options.transaction as Tx | undefined) ?? this.prisma.client;
    const rows = await db.supplyBalanceSnapshot.findMany({
      where: { accountId: { in: [...accountIds] } },
      distinct: ['accountId'],
      orderBy: [{ accountId: 'asc' }, ...newestFirst],
      include: { lines: { orderBy: { currency: 'asc' } } },
    });
    return new Map(rows.map((row) => [row.accountId, toReport(row)]));
  }

  /**
   * Totals per currency: the reports of the period, and the last one before it as the opening
   * balance.
   */
  async totals(db: Reader, accountId: string, from: Date, to: Date): Promise<ReportedTotals[]> {
    const include = { lines: true } as const;
    const [opening, inside] = [
      await db.supplyBalanceSnapshot.findFirst({
        where: { accountId, reportedAt: { lt: from } },
        orderBy: newestFirst,
        include,
      }),
      await db.supplyBalanceSnapshot.findMany({
        where: { accountId, reportedAt: { gte: from, lt: to } },
        orderBy: { reportedAt: 'asc' },
        include,
      }),
    ];
    const found = new Map<string, ReportedTotals>();
    for (const { reportedAt, lines } of opening ? [opening, ...inside] : inside) {
      for (const { currency, total } of lines) {
        const own = found.get(currency);
        if (own) {
          own.totals.push(total);
          own.to = reportedAt;
        } else found.set(currency, { currency, totals: [total], from: reportedAt, to: reportedAt });
      }
    }
    return [...found.values()].sort((a, b) => (a.currency < b.currency ? -1 : 1));
  }
}

function assertReport({ balances }: SupplierBalanceReport, reportedAt: Date): void {
  const amounts = balances.flatMap(({ total, granted, toppedUp }) => [total, granted, toppedUp]);
  const currencies = balances.map(({ currency }) => currency);
  const valid =
    !Number.isNaN(reportedAt.getTime()) &&
    amounts.every((amount) => amount === null || isBalanceAmount(amount)) &&
    currencies.every((currency) => /^[A-Z]{3}$/.test(currency)) &&
    new Set(currencies).size === currencies.length;
  // The report itself stays out of the message: it is the seller's text.
  if (!valid) {
    throw AppError.badRequest('INVALID_BALANCE_REPORT', 'The balance report cannot be read');
  }
}

const toReport = ({
  reportedAt,
  available,
  lines,
}: SupplyBalanceSnapshot & { lines: SupplyBalanceLine[] }): SupplierBalanceReport => ({
  source: 'supplier',
  reportedAt: reportedAt.toISOString(),
  available,
  balances: lines.map(({ currency, total, granted, toppedUp }) => ({
    currency,
    total,
    granted,
    toppedUp,
  })),
});
