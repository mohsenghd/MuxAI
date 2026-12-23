import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, EVENT_BUS, type Clock, type EventBus } from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

@Injectable()
export class WaitingHoldsAlertService {
  private readonly logger = new Logger('WaitingHoldsAlert');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Job. Tells operators that customer credit is held until one of them decides: on every run while
   * any is, which makes up for a crash. Subscribers limit the repeats. Never fails its caller.
   */
  async announce(): Promise<void> {
    try {
      // The time of parking is not stored. An unknown outcome is recorded in the transaction that
      // parks its hold; the sweep parks a hold at its first run after the expiry.
      const [waiting] = await this.prisma.client.$queryRaw<
        { count: number; oldestSince: Date | null }[]
      >`
        SELECT COUNT(*)::int AS count, MIN(LEAST(r.expires_at, u.created_at)) AS "oldestSince"
        FROM reservations r LEFT JOIN usage_records u ON u.reservation_id = r.id
        WHERE r.status = 'RECONCILE'`;
      if (!waiting?.oldestSince) return;
      this.events.publish({
        type: 'holds.waiting_for_operator',
        side: 'customer',
        count: waiting.count,
        oldestSince: waiting.oldestSince.toISOString(),
        occurredAt: this.clock.now().toISOString(),
      });
    } catch (error) {
      this.logger.warn(`waiting holds not announced: ${describeError(error)}`);
    }
  }
}
