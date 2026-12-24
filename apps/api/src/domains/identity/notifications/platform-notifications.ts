import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import {
  CLOCK,
  EVENT_BUS,
  SUPPLY_DIRECTORY_PORT,
  type Clock,
  type EventBus,
  type SupplyDirectoryPort,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { toSafeJson } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

interface ProviderEvent {
  providerId: string;
  providerName: string;
  occurredAt: string;
}

const RATES_AFTER_TERM = {
  REPUBLISHED: 'supply.rates_republished',
  STATED_KEPT: 'supply.stated_rate_kept',
  NO_RATE: 'supply.no_rate_after_term',
} as const;

/**
 * Tells every active operator about a provider that ran low, failed or recovered, about supplier
 * subscriptions that end soon or have ended, about supply that costs more than its price allows,
 * about a seller's usage count or balance that needs a look,
 * about what a new term did to the cost rates of its account, about an exchange rate that expires,
 * and once a day about held credit and held supplier capacity that wait for an operator. The rows
 * have no workspace; NotificationController shows them only while the user is an operator.
 */
@Injectable()
export class PlatformNotifications implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
    @Optional() @Inject(SUPPLY_DIRECTORY_PORT) private readonly supply?: SupplyDirectoryPort,
  ) {}

  onModuleInit(): void {
    this.events.subscribe('provider.low_balance', (e) => this.notifyProvider('provider.low_balance', e));
    this.events.subscribe('provider.health_changed', (e) =>
      this.notifyProvider(e.healthy ? 'provider.recovered' : 'provider.unhealthy', e),
    );
    // Announced once per term and threshold by the supply inventory.
    this.events.subscribe('supply.expiring', async ({ accountId, termId, daysLeft, expiresAt }) =>
      this.notifyOperators('supply.expiring', `${termId}:${daysLeft}`, {
        accountName: await this.accountName(accountId),
        daysLeft,
        expiresAt,
      }),
    );
    this.events.subscribe('supply.expired', async ({ accountId, termId, expiredAt }) =>
      this.notifyOperators('supply.expired', termId, {
        accountName: await this.accountName(accountId),
        expiredAt,
      }),
    );
    // Announced when a rate, price, margin, discount or threshold makes it worse, so one rate may
    // break the margin more than once: every event is an episode, and only its replay is not.
    this.events.subscribe(
      'supply.margin_breach',
      async ({ accountId, modelId, costRateId, severity, occurredAt }) =>
        this.notifyOperators(
          severity === 'WARNING' ? 'supply.margin_warning' : 'supply.margin_breach',
          `${accountId}:${modelId}:${costRateId}:${occurredAt}`,
          { accountName: await this.accountName(accountId), modelId },
        ),
    );
    this.events.subscribe('supply.rates_after_term', async ({ accountId, termId, outcome }) =>
      this.notifyOperators(RATES_AFTER_TERM[outcome], `${accountId}:${termId}:${outcome}`, {
        accountName: await this.accountName(accountId),
      }),
    );
    // The seller and MuxAI count differently, by more than the definition tolerates.
    this.events.subscribe(
      'supply.usage_difference',
      async ({ accountId, reconciliationId, definitionId, adopted }) =>
        this.notifyOperators('supply.usage_difference', `${reconciliationId}:${definitionId}`, {
          accountName: await this.accountName(accountId),
          adopted,
        }),
    );
    this.events.subscribe('supply.balance_low', async ({ accountId, currency, occurredAt }) =>
      this.notifyOperators('supply.balance_low', `${accountId}:${currency}:${occurredAt}`, {
        accountName: await this.accountName(accountId),
        currency,
      }),
    );
    // Repeated by the billing job until the operator confirms or changes the rate.
    this.events.subscribe('billing.exchange_rate_expiring', ({ expiresAt, expired }) =>
      this.notifyOperators(
        expired ? 'billing.exchange_rate_expired' : 'billing.exchange_rate_expiring',
        expiresAt ?? 'undated',
        expiresAt === null ? {} : { expiresAt },
      ),
    );
    // Repeated by every run of the sweepers while any hold waits: the first one of a UTC day counts.
    this.events.subscribe('holds.waiting_for_operator', ({ side, count, oldestSince, occurredAt }) =>
      this.notifyOperators(
        side === 'customer' ? 'holds.customer_waiting' : 'holds.capacity_waiting',
        occurredAt.slice(0, 'YYYY-MM-DD'.length),
        { count, oldestSince },
      ),
    );
  }

  private notifyProvider(kind: string, event: ProviderEvent): Promise<void> {
    return this.notifyOperators(kind, `${event.providerId}:${event.occurredAt}`, {
      providerName: event.providerName,
    });
  }

  private async accountName(accountId: string): Promise<string> {
    const [account] = (await this.supply?.accountSummaries([accountId])) ?? [];
    return account?.displayName ?? accountId;
  }

  /**
   * One row per operator and episode. A low balance is announced again about every minute while it
   * lasts; the partial unique (user, dedupeKey) index drops the repeats, whichever process sends them.
   */
  private async notifyOperators(
    kind: string,
    episode: string,
    params: Record<string, string | number | boolean>,
  ): Promise<void> {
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
        params: toSafeJson(params) as Prisma.InputJsonObject,
        dedupeKey: `${kind}:${episode}`,
        createdAt,
      })),
      skipDuplicates: true,
    });
  }
}
