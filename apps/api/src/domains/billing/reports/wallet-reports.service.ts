// Customer-facing reads, always scoped by the principal's workspace. Supplier cost, margin and
// internal accounts never leave this file. A MEMBER sees only their own usage.
import { Inject, Injectable } from '@nestjs/common';
import {
  CLOCK,
  formatNanoUsd,
  type BillingOverviewDto,
  type Clock,
  type CreditLotDto,
  type NanoUsd,
  type LedgerTransactionDto,
  type LedgerTransactionType,
  type DatedPageQuery,
  type SessionPrincipal,
  type UsageRecordDto,
  type WalletDto,
} from '@muxai/contracts';
import {
  Prisma,
  type LedgerLeg,
  type LedgerTransaction,
  type Reservation,
  type UsageRecord,
} from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { afterCursor, NEWEST_FIRST, toPage } from '../database.ts';
import { accountId } from '../ledger/accounts.ts';
import { BudgetsService } from '../budgets/budgets.service.ts';
import { EntitlementService } from '../subscriptions/entitlement.service.ts';
import { createdWithin } from './range.ts';
import { BillingSettingsService } from '../settings.service.ts';

const OVERVIEW_DAYS = 30;
const DAY_MS = 86_400_000;

@Injectable()
export class WalletReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: BillingSettingsService,
    private readonly budgets: BudgetsService,
    private readonly entitlements: EntitlementService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async wallet(principal: SessionPrincipal): Promise<WalletDto> {
    const [wallet, settings] = await Promise.all([
      this.prisma.client.walletBalance.findUnique({
        where: { workspaceId: principal.workspaceId },
      }),
      this.settings.get(),
    ]);
    return {
      available: formatNanoUsd(wallet?.available ?? 0n),
      reserved: formatNanoUsd(wallet?.reserved ?? 0n),
      tomanPerUsd: settings.tomanPerUsd.toString(),
    };
  }

  /**
   * The last 30 UTC days including today; days without usage are zero. A MEMBER sees their own
   * figures and nothing about the workspace wallet.
   */
  async overview(principal: SessionPrincipal): Promise<BillingOverviewDto> {
    const admin = principal.role === 'ADMIN';
    const [wallet, spend, budget, allowance] = await Promise.all([
      admin ? this.wallet(principal) : null,
      this.daily(principal.workspaceId, admin ? undefined : principal.userId),
      this.budgets.own(principal),
      this.entitlements.allowanceDto(principal),
    ]);
    return { wallet, ...spend, budget, allowance };
  }

  /** Usage of a workspace without users, keys or requests: what a reseller may see. */
  async aggregate(workspaceId: string) {
    const [spend, models] = await Promise.all([
      this.daily(workspaceId),
      this.prisma.client.$queryRaw<{ modelId: string; amount: string; requests: number }[]>`
        SELECT model_id AS "modelId", SUM(charged)::text AS amount, COUNT(*)::int AS requests
        FROM usage_records
        WHERE workspace_id = ${workspaceId} AND funding::text = 'WALLET' AND created_at >= ${this.since()}
        GROUP BY model_id ORDER BY SUM(charged) DESC, model_id`,
    ]);
    return {
      ...spend,
      byModel: models.map((row) => ({ ...row, amount: formatNanoUsd(BigInt(row.amount)) })),
    };
  }

  /** Same window as the overview, for several workspaces at once. */
  async spendByWorkspace(
    ids: string[],
  ): Promise<Map<string, { amount: NanoUsd; requests: number }>> {
    const rows = await this.prisma.client.$queryRaw<
      { id: string; amount: string; requests: number }[]
    >`
      SELECT workspace_id AS id, SUM(charged)::text AS amount, COUNT(*)::int AS requests
      FROM usage_records
      WHERE workspace_id = ANY(${ids}) AND funding::text = 'WALLET' AND created_at >= ${this.since()}
      GROUP BY workspace_id`;
    return new Map(
      rows.map((row) => [row.id, { amount: BigInt(row.amount), requests: row.requests }]),
    );
  }

  /** Credit left in the wallet, in the order it will be spent. */
  async lots(workspaceId: string): Promise<CreditLotDto[]> {
    const rows = await this.prisma.client.creditLot.findMany({
      where: { workspaceId, remaining: { gt: 0n } },
      orderBy: [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      originalAmount: formatNanoUsd(row.originalAmount),
      remaining: formatNanoUsd(row.remaining),
      expiresAt: row.expiresAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  private since(): Date {
    const now = this.clock.now();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return new Date(today - (OVERVIEW_DAYS - 1) * DAY_MS);
  }

  private async daily(workspaceId: string, userId?: string) {
    const since = this.since();
    const own = userId === undefined ? Prisma.empty : Prisma.sql`AND user_id = ${userId}`;
    const rows = await this.prisma.client.$queryRaw<
      { day: string; amount: string; requests: number }[]
    >`
      SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
             SUM(charged)::text AS amount, COUNT(*)::int AS requests
      FROM usage_records
      WHERE workspace_id = ${workspaceId} AND funding::text = 'WALLET' AND created_at >= ${since} ${own}
      GROUP BY 1`;
    const byDay = new Map(rows.map((row) => [row.day, row]));
    return {
      spend30d: formatNanoUsd(rows.reduce((sum, row) => sum + BigInt(row.amount), 0n)),
      requests30d: rows.reduce((sum, row) => sum + row.requests, 0),
      dailySpend: Array.from({ length: OVERVIEW_DAYS }, (_, i) => {
        const date = new Date(since.getTime() + i * DAY_MS).toISOString().slice(0, 10);
        const row = byDay.get(date);
        return {
          date,
          amount: formatNanoUsd(BigInt(row?.amount ?? '0')),
          requests: row?.requests ?? 0,
        };
      }),
    };
  }

  async transactions(principal: SessionPrincipal, query: DatedPageQuery) {
    const { workspaceId } = principal;
    const rows = await this.prisma.client.ledgerTransaction.findMany({
      where: {
        AND: [
          { OR: [{ workspaceId }, { counterpartyWorkspaceId: workspaceId }] },
          { type: { not: 'REVENUE_RECOGNITION' } },
          createdWithin(query),
          afterCursor(query.cursor),
        ],
      },
      include: { legs: true },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (row) => toTransactionDto(row, workspaceId));
  }

  async usage(principal: SessionPrincipal, query: DatedPageQuery) {
    const rows = await this.prisma.client.usageRecord.findMany({
      where: {
        workspaceId: principal.workspaceId,
        ...(principal.role === 'ADMIN' ? {} : { userId: principal.userId }),
        ...createdWithin(query),
        ...afterCursor(query.cursor),
      },
      include: WITH_HOLD,
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, toUsageDto);
  }
}

export function toTransactionDto(
  row: LedgerTransaction & { legs: LedgerLeg[] },
  workspaceId: string,
): LedgerTransactionDto {
  const delta = (bucket: 'available' | 'reserved') => {
    const id = accountId({ wallet: workspaceId, bucket });
    return row.legs.reduce(
      (sum, leg) =>
        sum +
        (leg.toAccountId === id ? leg.amount : 0n) -
        (leg.fromAccountId === id ? leg.amount : 0n),
      0n,
    );
  };
  return {
    id: row.id,
    type: viewedType(row, workspaceId),
    createdAt: row.createdAt.toISOString(),
    availableDelta: formatNanoUsd(delta('available')),
    reservedDelta: formatNanoUsd(delta('reserved')),
    externalReference: row.externalReference,
    relatedRequestId: row.relatedRequestId,
    original:
      row.originalAmount !== null && row.originalCurrency !== null && row.tomanPerUsd !== null
        ? {
            amount: row.originalAmount.toString(),
            currency: row.originalCurrency,
            tomanPerUsd: row.tomanPerUsd.toString(),
          }
        : null,
    note: row.note,
  };
}

function viewedType(row: LedgerTransaction, workspaceId: string): LedgerTransactionType {
  if (row.type === 'TRANSFER')
    return row.workspaceId === workspaceId ? 'TRANSFER_OUT' : 'TRANSFER_IN';
  if (row.type === 'REVENUE_RECOGNITION')
    throw new Error('internal transaction in a customer list');
  return row.type;
}

const FUNDING = { WALLET: 'wallet', SUBSCRIPTION: 'subscription' } as const;
const OUTCOME = { COMPLETED: 'completed', PARTIAL: 'partial', FAILED: 'failed' } as const;
const SOURCE = { PROVIDER: 'provider', ESTIMATED: 'estimated', UNKNOWN: 'unknown' } as const;

export const WITH_HOLD = {
  reservation: { select: { status: true, amount: true, createdAt: true } },
} as const;
export type UsageWithHold = UsageRecord & {
  reservation: Pick<Reservation, 'status' | 'amount' | 'createdAt'>;
};

/** The operator's reasons are internal; the customer gets one of two plain ones. */
function toHold(row: UsageWithHold): UsageRecordDto['hold'] {
  const { status, amount, createdAt } = row.reservation;
  if (status !== 'RECONCILE') return null;
  return {
    amount: formatNanoUsd(amount),
    reason: row.reconciliationReasons.includes('PROVIDER_OUTCOME_UNKNOWN')
      ? 'outcome_unknown'
      : 'usage_unknown',
    since: createdAt.toISOString(),
  };
}

export function toUsageDto(row: UsageWithHold): UsageRecordDto {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    requestId: row.requestId,
    modelId: row.modelId,
    funding: FUNDING[row.funding],
    surface: row.surface,
    userId: row.userId,
    apiKeyId: row.apiKeyId,
    outcome: OUTCOME[row.outcome],
    inputTokens: Number(row.inputTokens), // non-money: token count
    cachedInputTokens: Number(row.cachedInputTokens), // non-money: token count
    outputTokens: Number(row.outputTokens), // non-money: token count
    reasoningTokens: Number(row.reasoningTokens), // non-money: token count
    charged: formatNanoUsd(row.charged),
    priceVersionId: row.priceVersionId,
    discountBps: row.discountBps,
    usageSource: SOURCE[row.usageSource],
    hold: toHold(row),
  };
}
