// Operator reads: wallets, raw ledger transactions and the reconciliation queues.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  DIRECTORY_PORT,
  formatNanoUsd,
  type AdminTransactionDto,
  type AdminTransactionsQuery,
  type AdminWalletDto,
  type Clock,
  type DirectoryPort,
  type LedgerCheckDto,
  type PageQuery,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { afterCursor, NEWEST_FIRST, toPage } from '../database.ts';
import { BOUND_COLUMNS, boundFields, lostBounds } from '../charging/cost-bound.ts';
import type { PostedTransaction } from '../ledger/ledger.service.ts';
import { ReconciliationService } from '../ledger/reconciliation.service.ts';
import { WalletReportsService } from '../reports/wallet-reports.service.ts';
import { WAITING_HOLDS, WAITING_USAGE } from '../waiting.ts';

const FUNDING = { WALLET: 'wallet', SUBSCRIPTION: 'subscription' } as const;

@Injectable()
export class AdminBillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: WalletReportsService,
    private readonly reconciliation: ReconciliationService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Money must never be created for a workspace that does not exist. */
  async requireWorkspace(workspaceId: string) {
    const workspace = await this.directory.getWorkspace(workspaceId);
    if (!workspace) throw AppError.notFound('Workspace not found');
    return workspace;
  }

  async wallet(workspaceId: string): Promise<AdminWalletDto> {
    const workspace = await this.requireWorkspace(workspaceId);
    const [balance, lots] = await Promise.all([
      this.prisma.client.walletBalance.findUnique({ where: { workspaceId } }),
      this.reports.lots(workspaceId),
    ]);
    return {
      workspaceId,
      workspaceName: workspace.name,
      available: formatNanoUsd(balance?.available ?? 0n),
      reserved: formatNanoUsd(balance?.reserved ?? 0n),
      lots,
    };
  }

  async transactions(query: AdminTransactionsQuery) {
    const { workspaceId } = query;
    const rows = await this.prisma.client.ledgerTransaction.findMany({
      where: {
        AND: [
          workspaceId ? { OR: [{ workspaceId }, { counterpartyWorkspaceId: workspaceId }] } : {},
          afterCursor(query.cursor),
        ],
      },
      include: { legs: { orderBy: { position: 'asc' } } },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, toAdminTransactionDto);
  }

  async transaction(id: string): Promise<AdminTransactionDto> {
    return toAdminTransactionDto(
      await this.prisma.client.ledgerTransaction.findUniqueOrThrow({
        where: { id },
        include: { legs: { orderBy: { position: 'asc' } } },
      }),
    );
  }

  async check(): Promise<LedgerCheckDto> {
    const differences = await this.reconciliation.findDifferences();
    return {
      ok: differences.length === 0,
      checkedAt: this.clock.now().toISOString(),
      differences: differences.map((d) => ({
        ...d,
        expected: formatNanoUsd(d.expected),
        actual: formatNanoUsd(d.actual),
      })),
    };
  }

  async holds(query: PageQuery) {
    const rows = await this.prisma.client.reservation.findMany({
      where: { ...WAITING_HOLDS, ...afterCursor(query.cursor) },
      include: { usageRecord: { select: { id: true, attempts: { select: BOUND_COLUMNS } } } },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    const lost = rows
      .filter((row) => !row.usageRecord?.attempts.length)
      .map((row) => row.requestId);
    const [names, bounds] = await Promise.all([
      this.names(rows),
      lostBounds(this.prisma.client, lost),
    ]);
    return toPage(rows, query.limit, (row) => {
      const bound = bounds.get(row.requestId);
      return {
        reservationId: row.id,
        requestId: row.requestId,
        workspaceId: row.workspaceId,
        workspaceName: names.get(row.workspaceId) ?? row.workspaceId,
        modelId: row.modelId,
        funding: FUNDING[row.funding],
        held: formatNanoUsd(row.amount),
        reason: row.statusReason,
        createdAt: row.createdAt.toISOString(),
        usageRecordId: row.usageRecord?.id ?? null,
        ...(bound === undefined || bound === null
          ? boundFields(row.usageRecord?.attempts ?? [])
          : { overflowExposure: formatNanoUsd(bound), supplierCostBound: formatNanoUsd(bound) }),
      };
    });
  }

  /** Closed requests with an open question. Parked holds are listed separately. */
  async pendingUsage(query: PageQuery) {
    const rows = await this.prisma.client.usageRecord.findMany({
      where: { ...WAITING_USAGE, ...afterCursor(query.cursor) },
      include: { attempts: { select: BOUND_COLUMNS } },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    const names = await this.names(rows);
    return toPage(rows, query.limit, (row) => ({
      usageRecordId: row.id,
      requestId: row.requestId,
      workspaceId: row.workspaceId,
      workspaceName: names.get(row.workspaceId) ?? row.workspaceId,
      modelId: row.modelId,
      funding: FUNDING[row.funding],
      createdAt: row.createdAt.toISOString(),
      reasons: row.reconciliationReasons,
      computedCharge: formatNanoUsd(row.computedCharge),
      charged: formatNanoUsd(row.charged),
      writtenOff: formatNanoUsd(row.writtenOff),
      supplierCost: row.supplierCost === null ? null : formatNanoUsd(row.supplierCost),
      knownSupplierCost: formatNanoUsd(row.knownSupplierCost),
      ...boundFields(row.attempts),
    }));
  }

  private async names(rows: { workspaceId: string }[]): Promise<Map<string, string>> {
    const workspaces = await this.directory.getWorkspaces([
      ...new Set(rows.map((r) => r.workspaceId)),
    ]);
    return new Map(workspaces.map((w) => [w.id, w.name]));
  }
}

function toAdminTransactionDto(row: PostedTransaction): AdminTransactionDto {
  const { metadata } = row;
  const reason =
    metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata.reason
      : undefined;
  return {
    id: row.id,
    type: row.type,
    workspaceId: row.workspaceId,
    counterpartyWorkspaceId: row.counterpartyWorkspaceId,
    createdAt: row.createdAt.toISOString(),
    legs: row.legs.map((leg) => ({
      from: leg.fromAccountId,
      to: leg.toAccountId,
      amount: formatNanoUsd(leg.amount),
    })),
    externalReference: row.externalReference,
    relatedRequestId: row.relatedRequestId,
    relatedTransactionId: row.relatedTransactionId,
    actorUserId: row.actorUserId,
    note: row.note ?? (typeof reason === 'string' ? reason : null),
  };
}
