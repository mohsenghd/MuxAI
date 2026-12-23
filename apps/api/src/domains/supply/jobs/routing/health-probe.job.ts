import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { JOB_REGISTRY } from '@muxai/contracts';
import type { JobRegistry } from '@muxai/contracts';
import { PROCESS_ROLE, type ProcessRole } from '../../../../common/tokens.ts';
import { HealthProbeService } from '../../routing/health-probe.service.ts';

export const SUPPLY_HEALTH_PROBE_JOB = 'supply.health-probe';

@Injectable()
export class SupplyHealthProbeJob implements OnModuleInit {
  constructor(
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    private readonly probe: HealthProbeService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(SUPPLY_HEALTH_PROBE_JOB, () => this.probe.run());
    this.jobs.schedule(SUPPLY_HEALTH_PROBE_JOB, 60);
  }
}
