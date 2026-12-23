// Fingerprints of stored supplier keys that have none yet (after an upgrade or a new identity key),
// and a warning about accounts that are one account at the supplier. It disables nothing: which of
// them is the real one is for an operator to say.
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleInit,
} from '@nestjs/common';
import { JOB_REGISTRY, type JobRegistry } from '@muxai/contracts';
import { describeError } from '../../../../common/logging/redact.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../../common/tokens.ts';
import { IdentityService } from '../../inventory/identity.service.ts';

export const SUPPLY_IDENTITY_JOB = 'supply.inventory.identity';

@Injectable()
export class SupplyIdentityJob implements OnModuleInit, OnApplicationBootstrap {
  private readonly logger = new Logger('SupplyIdentity');

  constructor(
    private readonly identity: IdentityService,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(SUPPLY_IDENTITY_JOB, async () => void (await this.run()));
    this.jobs.schedule(SUPPLY_IDENTITY_JOB, 3600);
  }

  /** Once at every start of a worker, without waiting for the first interval. */
  async onApplicationBootstrap(): Promise<void> {
    if (this.role !== 'worker') return;
    try {
      await this.run();
    } catch (error) {
      this.logger.error(`supplier identity check failed: ${describeError(error)}`);
    }
  }

  async run(): Promise<{ unreadable: number; duplicates: number }> {
    const { unreadable } = await this.identity.backfill();
    const differences = await this.identity.check();
    const result = { unreadable, duplicates: differences.length };
    if (unreadable + differences.length > 0)
      this.logger.warn(JSON.stringify({ msg: 'supplier identity', ...result, differences }));
    return result;
  }
}
