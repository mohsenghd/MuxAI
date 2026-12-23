// Wallets of deleted workspaces. Closing moves no money: requests already accepted settle, what
// is left stays a liability, and an operator returns it with an ordinary correction.
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  AUDIT_PORT,
  CLOCK,
  DIRECTORY_PORT,
  EVENT_BUS,
  formatNanoUsd,
  type AuditPort,
  type Clock,
  type ClosedWalletDto,
  type DirectoryPort,
  type EventBus,
  type WorkspaceCredit,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { inTransaction, type Tx } from '../database.ts';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.ts';
import { LedgerService } from './ledger.service.ts';

@Injectable()
export class WalletClosingService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly subscriptions: SubscriptionsService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    this.events.subscribe('workspace.deleted', ({ workspaceId }) => this.close(workspaceId));
  }

  /**
   * For the event, which is repeated for some days. The deletion itself has already closed the
   * wallet, so no subscription can start while the existing ones are being ended.
   */
  async close(workspaceId: string): Promise<void> {
    await inTransaction(this.prisma.client, (tx) => this.closeIn(tx, workspaceId));
    await this.subscriptions.endAll(workspaceId, 'workspace deleted');
  }

  /**
   * Close the wallet in the caller's transaction and return the credit left. Funding that is
   * under way either committed before the lock and is counted here, or is refused after it. A
   * missing wallet is created closed, so it cannot be opened later. Idempotent.
   *
   * Billing never waits for a workspace row, so a caller may hold that lock.
   */
  async closeIn(tx: Tx, workspaceId: string): Promise<WorkspaceCredit> {
    const { wallet } = await this.ledger.lockWallet(tx, workspaceId);
    const { available, reserved } = wallet;
    if (wallet.closedAt) return { available, reserved };
    await tx.walletBalance.update({
      where: { workspaceId },
      data: { closedAt: this.clock.now() },
    });
    await this.audit.record(
      {
        principal: null,
        workspaceId,
        action: 'wallet.closed',
        targetType: 'wallet',
        targetId: workspaceId,
        metadata: { available: formatNanoUsd(available), reserved: formatNanoUsd(reserved) },
      },
      { transaction: tx },
    );
    return { available, reserved };
  }

  /** Closed wallets that still hold credit, newest first. */
  async withCredit(): Promise<ClosedWalletDto[]> {
    const rows = await this.prisma.client.walletBalance.findMany({
      where: {
        closedAt: { not: null },
        OR: [{ available: { gt: 0n } }, { reserved: { gt: 0n } }],
      },
      orderBy: [{ closedAt: 'desc' }, { workspaceId: 'asc' }],
    });
    const workspaces = await this.directory.getWorkspaces(rows.map((row) => row.workspaceId));
    const names = new Map(workspaces.map((w) => [w.id, w.name]));
    return rows.map((row) => ({
      workspaceId: row.workspaceId,
      workspaceName: names.get(row.workspaceId) ?? row.workspaceId,
      closedAt: (row.closedAt ?? new Date(0)).toISOString(),
      available: formatNanoUsd(row.available),
      reserved: formatNanoUsd(row.reserved),
    }));
  }
}
