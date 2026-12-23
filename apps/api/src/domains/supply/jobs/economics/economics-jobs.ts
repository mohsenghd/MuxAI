// Recurring jobs of supply economics. Closing a month is idempotent: a closed one is left alone.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JOB_REGISTRY, type JobRegistry } from '@muxai/contracts';
import { PROCESS_ROLE, type ProcessRole } from '../../../../common/tokens.ts';
import { AllocationsService } from '../../economics/allocations.service.ts';

export const CLOSE_PERIODS_JOB = 'supply.close-periods';

@Injectable()
export class SupplyEconomicsJobs implements OnModuleInit {
  private readonly logger = new Logger('SupplyEconomicsJobs');

  constructor(
    private readonly allocations: AllocationsService,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(CLOSE_PERIODS_JOB, () => this.closePeriods());
    this.jobs.schedule(CLOSE_PERIODS_JOB, 3600);
  }

  async closePeriods(): Promise<void> {
    const { closed, failed } = await this.allocations.closeDue();
    if (closed > 0) this.logger.log(`${String(closed)} account months closed`);
    // Failing the job makes it visible in System health; the months are tried again next time.
    if (failed.length > 0) {
      throw new Error(`months of ${String(failed.length)} supply accounts could not be closed`);
    }
  }
}
