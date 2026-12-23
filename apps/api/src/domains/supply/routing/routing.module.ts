// Supply routing. Owner: NOVA. Provides and exports: SUPPLY_HEALTH_PORT, SUPPLY_CONNECTION_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';
import { SUPPLY_CONNECTION_PORT, SUPPLY_HEALTH_PORT } from '@muxai/contracts';
import { POOL_POLICIES } from '../../gateway/supply/supply-ports.service.ts';
import { PoolPoliciesService } from './pool-policies.service.ts';
import { SupplyConnectionService } from './supply-connection.service.ts';
import { SupplyHealthService } from './supply-health.service.ts';

@Global()
@Module({
  controllers: [],
  providers: [
    SupplyHealthService,
    SupplyConnectionService,
    PoolPoliciesService,
    { provide: SUPPLY_HEALTH_PORT, useExisting: SupplyHealthService },
    { provide: SUPPLY_CONNECTION_PORT, useExisting: SupplyConnectionService },
    { provide: POOL_POLICIES, useExisting: PoolPoliciesService },
  ],
  exports: [POOL_POLICIES, SUPPLY_HEALTH_PORT, SUPPLY_CONNECTION_PORT],
})
export class SupplyRoutingModule {}
