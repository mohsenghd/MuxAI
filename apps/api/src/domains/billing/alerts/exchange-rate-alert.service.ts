import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, EVENT_BUS, type Clock, type EventBus } from '@muxai/contracts';
import { BillingSettingsService, exchangeRateState } from '../settings.service.ts';

@Injectable()
export class ExchangeRateAlertService {
  constructor(
    private readonly settings: BillingSettingsService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Job. Tells operators that the Toman rate expires soon or has expired: on every run while it
   * lasts, which makes up for a crash. Subscribers recognise repeats by `expiresAt` and `expired`.
   */
  async announce(): Promise<void> {
    const now = this.clock.now();
    const { expiresAt, noticeAt, stale, expiresSoon } = exchangeRateState(
      await this.settings.get(),
      now,
    );
    if (!stale && !expiresSoon) return;
    this.events.publish({
      type: 'billing.exchange_rate_expiring',
      expiresAt: expiresAt?.toISOString() ?? null,
      expired: stale,
      occurredAt: ((stale ? expiresAt : noticeAt) ?? now).toISOString(),
    });
  }
}
