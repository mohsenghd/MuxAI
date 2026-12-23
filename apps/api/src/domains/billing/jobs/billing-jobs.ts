// Recurring billing jobs. Each handler is idempotent: it re-reads state under a lock and does
// nothing when there is nothing to do, so retries and overlapping runs are harmless.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JOB_REGISTRY, type JobRegistry } from '@muxai/contracts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';
import { AlertsService } from '../alerts/alerts.service.ts';
import { ExchangeRateAlertService } from '../alerts/exchange-rate-alert.service.ts';
import { WaitingHoldsAlertService } from '../alerts/waiting-holds-alert.service.ts';
import { ReservationsService } from '../charging/reservations.service.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.ts';

export const BILLING_JOBS = {
  sweepReservations: 'billing.sweep-reservations',
  expireCredit: 'billing.expire-credit',
  subscriptionLifecycle: 'billing.subscription-lifecycle',
  deliverAlerts: 'billing.deliver-alerts',
} as const;

@Injectable()
export class BillingJobs implements OnModuleInit {
  private readonly logger = new Logger('BillingJobs');

  constructor(
    private readonly reservations: ReservationsService,
    private readonly credits: CreditService,
    private readonly subscriptions: SubscriptionsService,
    private readonly alerts: AlertsService,
    private readonly exchangeRate: ExchangeRateAlertService,
    private readonly waitingHolds: WaitingHoldsAlertService,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.every(60, BILLING_JOBS.sweepReservations, () => this.sweepReservations());
    this.every(300, BILLING_JOBS.expireCredit, () => this.expireCredit());
    this.every(300, BILLING_JOBS.subscriptionLifecycle, () => this.subscriptionLifecycle());
    this.every(60, BILLING_JOBS.deliverAlerts, () => this.deliverAlerts());
  }

  async deliverAlerts(): Promise<void> {
    await this.alerts.deliver();
    await this.alerts.announceAllowances();
    await this.exchangeRate.announce();
  }

  async sweepReservations(): Promise<void> {
    try {
      const { unsent, parked } = await this.reservations.sweepExpired();
      if (unsent > 0) this.logger.log(`${String(unsent)} holds of unsent requests released`);
      if (parked > 0) this.logger.warn(`${String(parked)} expired holds need reconciliation`);
    } finally {
      // Also after a failed sweep: what was parked before still waits.
      await this.waitingHolds.announce();
    }
  }

  async expireCredit(): Promise<void> {
    const wallets = await this.credits.expireAll();
    if (wallets > 0) this.logger.log(`credit expired in ${String(wallets)} wallets`);
  }

  async subscriptionLifecycle(): Promise<void> {
    const { ended, invoiced } = await this.subscriptions.runLifecycle();
    if (ended + invoiced > 0) {
      this.logger.log(
        `subscriptions: ${String(ended)} ended, ${String(invoiced)} renewal invoices`,
      );
    }
  }

  private every(seconds: number, name: string, handler: () => Promise<void>): void {
    this.jobs.register(name, handler);
    this.jobs.schedule(name, seconds);
  }
}
