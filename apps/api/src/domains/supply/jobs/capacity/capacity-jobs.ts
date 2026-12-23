import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { JOB_REGISTRY } from '@muxai/contracts';
import type { JobRegistry } from '@muxai/contracts';
import { ENV, PROCESS_ROLE, type ProcessRole } from '../../../../common/tokens.ts';
import { CapacityReservationsService } from '../../capacity/capacity-reservations.service.ts';

export const CAPACITY_SWEEP_JOB = 'supply.capacity-sweep';

@Injectable()
export class SupplyCapacityJobs implements OnModuleInit {
  private readonly logger = new Logger('SupplyCapacityJobs');

  constructor(
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(ENV) private readonly env: Env,
    private readonly reservations: CapacityReservationsService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(CAPACITY_SWEEP_JOB, () => this.sweep());
    this.jobs.schedule(CAPACITY_SWEEP_JOB, this.env.SUPPLY_SWEEP_INTERVAL_SECONDS);
  }

  private async sweep(): Promise<void> {
    const { released, reconciled, failed } = await this.reservations.sweepExpired();
    if (released + reconciled > 0) {
      this.logger.warn(`expired capacity holds: ${released} released, ${reconciled} to reconcile`);
    }
    // Failing the job makes it visible in System health; the holds are tried again next time.
    if (failed > 0) throw new Error(`${failed} capacity holds could not be recovered`);
  }
}
