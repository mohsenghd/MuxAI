// Delivers threshold alerts from the outbox. The rows are written by the ledger and the budgets
// in the transaction that crossed the threshold, so an alert is neither lost nor repeated.
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CLOCK,
  EVENT_BUS,
  formatNanoUsd,
  NOTIFICATION_PORT,
  type Clock,
  type EventBus,
  type NotificationPort,
} from '@muxai/contracts';
import type { BillingAlert } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';

const BATCH = 500;
const SCOPE = { WORKSPACE: 'workspace', MEMBER: 'member', API_KEY: 'api_key' } as const;

@Injectable()
export class AlertsService {
  private readonly logger = new Logger('BillingAlerts');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(NOTIFICATION_PORT) private readonly notifications: NotificationPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Job. A failed delivery stays in the outbox and is tried again on the next run. */
  async deliver(): Promise<number> {
    const due = await this.prisma.client.billingAlert.findMany({
      where: { deliveredAt: null },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    let delivered = 0;
    for (const alert of due) {
      try {
        await this.send(alert);
        await this.prisma.client.billingAlert.update({
          where: { id: alert.id },
          data: { deliveredAt: this.clock.now() },
        });
        delivered += 1;
      } catch (error) {
        this.logger.error(`alert ${alert.id} was not delivered: ${String(error)}`);
      }
    }
    return delivered;
  }

  private async send(alert: BillingAlert): Promise<void> {
    const { workspaceId, thresholdPercent, total, used } = alert;
    const amounts = {
      thresholdPercent,
      totalUsd: formatNanoUsd(total),
      usedUsd: formatNanoUsd(used),
    };
    const dedupeKey = `billing-alert:${alert.id}`;
    if (alert.kind === 'WALLET_BALANCE') {
      await this.notifications.notify({
        workspaceId,
        userId: null,
        kind: 'wallet.low_balance',
        params: { ...amounts, remainingUsd: formatNanoUsd(total > used ? total - used : 0n) },
        dedupeKey,
      });
      this.events.publish({
        type: 'wallet.low_balance',
        workspaceId,
        thresholdPercent: thresholdPercent as 70 | 90 | 100, // CHECK constraint
      });
      return;
    }
    if (!alert.budgetScope || !alert.budgetScopeId) throw new Error('budget alert without scope');
    const notice = {
      workspaceId,
      kind: 'budget.threshold',
      params: { ...amounts, scope: SCOPE[alert.budgetScope], scopeId: alert.budgetScopeId },
      dedupeKey,
    };
    await this.notifications.notify({ ...notice, userId: null });
    if (alert.budgetScope === 'MEMBER') {
      // An admin who is that member has the same dedupe key and gets it once.
      await this.notifications.notify({ ...notice, userId: alert.budgetScopeId });
    }
  }
}
