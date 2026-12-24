import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, EVENT_BUS, JOB_REGISTRY } from '@muxai/contracts';
import type { Clock, EventBus, JobRegistry } from '@muxai/contracts';
import { describeError } from '../../../../common/logging/redact.ts';
import { ENV, PROCESS_ROLE, type ProcessRole } from '../../../../common/tokens.ts';
import { AccountStateService } from '../../capacity/account-state.service.ts';
import { CapacityReservationsService } from '../../capacity/capacity-reservations.service.ts';
import { QuotaSyncService } from '../../capacity/quota-sync.service.ts';

export const CAPACITY_SWEEP_JOB = 'supply.capacity-sweep';
export const QUOTA_SYNC_JOB = 'supply.quota-sync';
export const BALANCE_SYNC_JOB = 'supply.balance-sync';
const SYNC_INTERVAL_SECONDS = 60;
const BALANCE_INTERVAL_SECONDS = 600;

@Injectable()
export class SupplyCapacityJobs implements OnModuleInit {
  private readonly logger = new Logger('SupplyCapacityJobs');

  constructor(
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    private readonly reservations: CapacityReservationsService,
    private readonly accountStates: AccountStateService,
    private readonly quotaSync: QuotaSyncService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(CAPACITY_SWEEP_JOB, async () => {
      try {
        await this.sweep();
      } finally {
        await this.announceWaiting();
      }
    });
    this.jobs.schedule(CAPACITY_SWEEP_JOB, this.env.SUPPLY_SWEEP_INTERVAL_SECONDS);
    this.jobs.register(QUOTA_SYNC_JOB, async () => void (await this.quotaSync.run()));
    this.jobs.schedule(QUOTA_SYNC_JOB, SYNC_INTERVAL_SECONDS);
    this.jobs.register(BALANCE_SYNC_JOB, async () => void (await this.quotaSync.balances()));
    this.jobs.schedule(BALANCE_SYNC_JOB, BALANCE_INTERVAL_SECONDS);
  }

  private async sweep(): Promise<void> {
    const { released, reconciled, failed } = await this.reservations.sweepExpired();
    if (released + reconciled > 0) {
      this.logger.warn(`expired capacity holds: ${released} released, ${reconciled} to reconcile`);
    }
    // Accounts whose quota has been reset return to service.
    const states = await this.accountStates.refresh();
    // Failing the job makes it visible in System health; both are tried again next time.
    if (failed > 0) throw new Error(`${failed} capacity holds could not be recovered`);
    if (states.failed > 0) throw new Error(`${states.failed} account states could not be updated`);
  }

  /**
   * Reservations that only an operator can close. Asked of the state on every run, so a crash
   * between parking one and saying so loses nothing. Never fails: the sweep is what matters.
   */
  private async announceWaiting(): Promise<void> {
    try {
      const { count, oldestSince } = await this.reservations.waitingForOperator();
      if (!oldestSince) return;
      this.events.publish({
        type: 'holds.waiting_for_operator',
        side: 'capacity',
        count,
        oldestSince: oldestSince.toISOString(),
        occurredAt: this.clock.now().toISOString(),
      });
    } catch (error) {
      this.logger.warn(`waiting capacity holds not announced: ${describeError(error)}`);
    }
  }
}
