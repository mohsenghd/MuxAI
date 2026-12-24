// Supply routing. Owner: NOVA. Provides and exports: SUPPLY_HEALTH_PORT, SUPPLY_CONNECTION_PORT,
// SUPPLY_RELIABILITY_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';
import {
  SUPPLY_CONNECTION_PORT,
  SUPPLY_HEALTH_PORT,
  SUPPLY_RELIABILITY_PORT,
} from '@muxai/contracts';
import { SupplyHealthProbeJob } from '../jobs/routing/health-probe.job.ts';
import { DecisionsService } from './decisions.service.ts';
import { DistributionPreviewService } from './distribution-preview.service.ts';
import { HealthProbeService } from './health-probe.service.ts';
import { IncidentsService } from './incidents.service.ts';
import { PoliciesService } from './policies.service.ts';
import { PoolOperationsService } from './pool-operations.service.ts';
import { ReliabilityService } from './reliability.service.ts';
import { SupplyRoutingController } from './routing.controller.ts';
import { SimulatorService } from './simulator.service.ts';
import { SourceHealthService } from './source-health.service.ts';
import { SupplyConnectionService } from './supply-connection.service.ts';
import { SupplyHealthService } from './supply-health.service.ts';

@Global()
@Module({
  controllers: [SupplyRoutingController],
  providers: [
    SupplyHealthService,
    SupplyConnectionService,
    PoliciesService,
    SimulatorService,
    DistributionPreviewService,
    PoolOperationsService,
    DecisionsService,
    IncidentsService,
    SourceHealthService,
    ReliabilityService,
    HealthProbeService,
    SupplyHealthProbeJob,
    { provide: SUPPLY_HEALTH_PORT, useExisting: SupplyHealthService },
    { provide: SUPPLY_CONNECTION_PORT, useExisting: SupplyConnectionService },
    { provide: SUPPLY_RELIABILITY_PORT, useExisting: ReliabilityService },
  ],
  exports: [SUPPLY_HEALTH_PORT, SUPPLY_CONNECTION_PORT, SUPPLY_RELIABILITY_PORT],
})
export class SupplyRoutingModule {}
