// Delivers threshold alerts from the outbox. The rows are written by the ledger and the budgets
// in the transaction that crossed the threshold, so an alert is neither lost nor repeated.
// Allowance alerts need no outbox: the meter itself says what was reached, and it only grows.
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
import { LOWEST_THRESHOLD, thresholdReached } from './thresholds.ts';

const BATCH = 500;
const SCOPE = { WORKSPACE: 'workspace', MEMBER: 'member', API_KEY: 'api_key' } as const;

@Injectable()
export class AlertsService {
  private readonly logger = new Logger('BillingAlerts');
  /** Allowance alerts already sent for the current periods. Only saves work; see below. */
  private announced = new Set<string>();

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

  /**
   * Job. Tells the holder of a seat when 70, 90 or 100 percent of the period's allowance is used:
   * once per threshold, and only the highest one reached. The notification store drops repeats by
   * their key, also after a restart. Holds do not count, as with wallets and budgets.
   */
  async announceAllowances(): Promise<number> {
    const now = this.clock.now();
    const rows = await this.prisma.client.$queryRaw<
      {
        meterId: string;
        workspaceId: string;
        userId: string;
        limit: string;
        used: string;
        resetAt: Date;
      }[]
    >`
      SELECT m.id AS "meterId", s.workspace_id AS "workspaceId", s.user_id AS "userId",
             m.limit_amount::text AS "limit", m.consumed::text AS used, m.period_end AS "resetAt"
      FROM allowance_meters m
      JOIN subscription_seats s ON s.id = m.seat_id
      JOIN subscriptions b ON b.id = s.subscription_id
      WHERE m.period_start <= ${now} AND m.period_end > ${now}
        AND s.user_id IS NOT NULL AND b.status::text = 'ACTIVE' AND b.ends_at > ${now}
        AND m.limit_amount > 0
        AND m.consumed * 100 >= m.limit_amount * ${LOWEST_THRESHOLD}
      ORDER BY m.id`;
    const announced = new Set<string>();
    let sent = 0;
    for (const { meterId, workspaceId, userId, limit, used, resetAt } of rows) {
      const [total, consumed] = [BigInt(limit), BigInt(used)];
      const thresholdPercent = thresholdReached(consumed, total);
      const dedupeKey = `allowance-alert:${meterId}:${String(thresholdPercent)}`;
      const known = `${dedupeKey}:${userId}`;
      try {
        if (!this.announced.has(known)) {
          await this.notifications.notify({
            workspaceId,
            userId,
            kind: 'allowance.threshold',
            params: {
              thresholdPercent,
              totalUsd: formatNanoUsd(total),
              usedUsd: formatNanoUsd(consumed),
              remainingUsd: formatNanoUsd(total > consumed ? total - consumed : 0n),
              resetAt: resetAt.toISOString(),
            },
            dedupeKey,
          });
          sent += 1;
        }
        announced.add(known);
      } catch (error) {
        this.logger.error(
          `allowance alert of meter ${meterId} was not delivered: ${String(error)}`,
        );
      }
    }
    this.announced = announced;
    return sent;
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
