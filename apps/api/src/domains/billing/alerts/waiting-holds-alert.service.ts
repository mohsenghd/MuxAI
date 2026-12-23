import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, EVENT_BUS, type Clock, type EventBus } from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { WAITING_HOLDS, WAITING_USAGE } from '../waiting.ts';

@Injectable()
export class WaitingHoldsAlertService {
  private readonly logger = new Logger('WaitingHoldsAlert');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Job. Tells operators how many requests wait on their reconciliation lists: on every run while
   * any does, which makes up for a crash. Subscribers limit the repeats. Never fails its caller.
   */
  async announce(): Promise<void> {
    try {
      const { reservation, usageRecord } = this.prisma.client;
      // One snapshot: a decision can move a request from one list to the other.
      const [holds, unknown, usage] = await this.prisma.client.$transaction(
        [
          reservation.aggregate({ where: WAITING_HOLDS, _count: true, _min: { expiresAt: true } }),
          usageRecord.aggregate({
            where: { reservation: WAITING_HOLDS },
            _min: { createdAt: true },
          }),
          usageRecord.aggregate({ where: WAITING_USAGE, _count: true, _min: { createdAt: true } }),
        ],
        { isolationLevel: 'RepeatableRead' },
      );
      // The time of parking is not stored. An unknown outcome is recorded in the transaction that
      // parks its hold; the sweep parks a hold at its first run after the expiry.
      const [oldest] = [holds._min.expiresAt, unknown._min.createdAt, usage._min.createdAt]
        .filter((date) => date !== null)
        .sort((a, b) => a.getTime() - b.getTime());
      if (!oldest) return;
      this.events.publish({
        type: 'holds.waiting_for_operator',
        side: 'customer',
        count: holds._count + usage._count,
        oldestSince: oldest.toISOString(),
        occurredAt: this.clock.now().toISOString(),
      });
    } catch (error) {
      this.logger.warn(`waiting holds not announced: ${describeError(error)}`);
    }
  }
}
