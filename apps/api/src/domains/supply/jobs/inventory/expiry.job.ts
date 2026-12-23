// Moves agreements and accounts whose period has ended to EXPIRED. Routing does not wait for it:
// the agreement gate and the current term are checked on every attempt.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JOB_REGISTRY, type JobRegistry } from '@muxai/contracts';
import { PROCESS_ROLE, type ProcessRole } from '../../../../common/tokens.ts';
import { AgreementsService } from '../../inventory/agreements.service.ts';
import { LifecycleService } from '../../inventory/lifecycle.service.ts';

export const SUPPLY_EXPIRY_JOB = 'supply.inventory.expiry';

@Injectable()
export class SupplyExpiryJob implements OnModuleInit {
  private readonly logger = new Logger('SupplyExpiry');

  constructor(
    private readonly agreements: AgreementsService,
    private readonly lifecycle: LifecycleService,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(SUPPLY_EXPIRY_JOB, async () => void (await this.run()));
    this.jobs.schedule(SUPPLY_EXPIRY_JOB, 60);
  }

  async run(): Promise<{ agreements: number; accounts: number }> {
    const result = {
      agreements: await this.agreements.expireDue(),
      accounts: await this.lifecycle.expireDue(),
    };
    if (result.agreements + result.accounts > 0)
      this.logger.log(JSON.stringify({ msg: 'supply expired', ...result }));
    return result;
  }
}
