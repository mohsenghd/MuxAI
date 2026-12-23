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
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { inTransaction } from '../database.ts';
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
   * Idempotent; the event is repeated for some days. The wallet closes first, so no subscription
   * can start while the existing ones are being ended.
   */
  async close(workspaceId: string): Promise<void> {
    await inTransaction(this.prisma.client, async (tx) => {
      const { wallet } = await this.ledger.lockWallet(tx, workspaceId);
      if (wallet.closedAt) return;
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
          metadata: {
            available: formatNanoUsd(wallet.available),
            reserved: formatNanoUsd(wallet.reserved),
          },
        },
        { transaction: tx },
      );
    });
    await this.subscriptions.endAll(workspaceId, 'workspace deleted');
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
