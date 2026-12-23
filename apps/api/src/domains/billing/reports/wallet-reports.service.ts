// Customer-facing reads, always scoped by the principal's workspace. Supplier cost, margin and
// internal accounts never leave this file. A MEMBER sees only their own usage.
import { Inject, Injectable } from '@nestjs/common';
import {
  CLOCK,
  formatNanoUsd,
  type BillingOverviewDto,
  type Clock,
  type LedgerTransactionDto,
  type LedgerTransactionType,
  type PageQuery,
  type SessionPrincipal,
  type UsageRecordDto,
  type WalletDto,
} from '@muxai/contracts';
import { Prisma, type LedgerLeg, type LedgerTransaction, type UsageRecord } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { afterCursor, NEWEST_FIRST, toPage } from '../database.ts';
import { accountId } from '../ledger/accounts.ts';
import { BillingSettingsService } from '../settings.service.ts';

const OVERVIEW_DAYS = 30;
const DAY_MS = 86_400_000;

@Injectable()
export class WalletReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: BillingSettingsService,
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

  /** The last 30 UTC days including today; days without usage are zero. */
  async overview(principal: SessionPrincipal): Promise<BillingOverviewDto> {
    const now = this.clock.now();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const since = new Date(today - (OVERVIEW_DAYS - 1) * DAY_MS);
    const own =
      principal.role === 'ADMIN' ? Prisma.empty : Prisma.sql`AND user_id = ${principal.userId}`;
    const [wallet, rows] = await Promise.all([
      this.wallet(principal),
      this.prisma.client.$queryRaw<{ day: string; amount: string; requests: number }[]>`
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
               SUM(charged)::text AS amount, COUNT(*)::int AS requests
        FROM usage_records
        WHERE workspace_id = ${principal.workspaceId} AND funding::text = 'WALLET'
          AND created_at >= ${since} ${own}
        GROUP BY 1`,
    ]);
    const byDay = new Map(rows.map((row) => [row.day, row]));
    const dailySpend = Array.from({ length: OVERVIEW_DAYS }, (_, i) => {
      const date = new Date(since.getTime() + i * DAY_MS).toISOString().slice(0, 10);
      const row = byDay.get(date);
      return {
        date,
        amount: formatNanoUsd(BigInt(row?.amount ?? '0')),
        requests: row?.requests ?? 0,
      };
    });
    return {
      wallet,
      spend30d: formatNanoUsd(rows.reduce((sum, row) => sum + BigInt(row.amount), 0n)),
      requests30d: rows.reduce((sum, row) => sum + row.requests, 0),
      dailySpend,
    };
  }

  async transactions(principal: SessionPrincipal, query: PageQuery) {
    const { workspaceId } = principal;
    const rows = await this.prisma.client.ledgerTransaction.findMany({
      where: {
        AND: [
          { OR: [{ workspaceId }, { counterpartyWorkspaceId: workspaceId }] },
          { type: { not: 'REVENUE_RECOGNITION' } },
          afterCursor(query.cursor),
        ],
      },
      include: { legs: true },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (row) => toTransactionDto(row, workspaceId));
  }

  async usage(principal: SessionPrincipal, query: PageQuery) {
    const rows = await this.prisma.client.usageRecord.findMany({
      where: {
        workspaceId: principal.workspaceId,
        ...(principal.role === 'ADMIN' ? {} : { userId: principal.userId }),
        ...afterCursor(query.cursor),
      },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, toUsageDto);
  }
}

function toTransactionDto(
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

function toUsageDto(row: UsageRecord): UsageRecordDto {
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
    usageSource: SOURCE[row.usageSource],
  };
}
