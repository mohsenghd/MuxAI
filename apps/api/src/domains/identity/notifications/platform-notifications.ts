import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { CLOCK, EVENT_BUS, type Clock, type EventBus } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { toSafeJson } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

interface ProviderEvent {
  providerId: string;
  providerName: string;
  occurredAt: string;
}

/**
 * Tells every active operator about a provider that ran low, failed or recovered. The rows have no
 * workspace; NotificationController shows them only while the user is an operator.
 */
@Injectable()
export class PlatformNotifications implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    this.events.subscribe('provider.low_balance', (e) => this.notifyOperators('provider.low_balance', e));
    this.events.subscribe('provider.health_changed', (e) =>
      this.notifyOperators(e.healthy ? 'provider.recovered' : 'provider.unhealthy', e),
    );
  }

  /**
   * One row per operator and episode. A low balance is announced again about every minute while it
   * lasts; the partial unique (user, dedupeKey) index drops the repeats, whichever process sends them.
   */
  private async notifyOperators(kind: string, event: ProviderEvent): Promise<void> {
    const operators = await this.prisma.client.user.findMany({
      where: { isPlatformOperator: true, status: 'ACTIVE' },
      select: { id: true },
    });
    const createdAt = this.clock.now();
    await this.prisma.client.notification.createMany({
      data: operators.map(({ id }) => ({
        workspaceId: null,
        userId: id,
        kind,
        params: toSafeJson({ providerName: event.providerName }) as Prisma.InputJsonObject,
        dedupeKey: `${kind}:${event.providerId}:${event.occurredAt}`,
        createdAt,
      })),
      skipDuplicates: true,
    });
  }
}
