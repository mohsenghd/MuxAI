// Supply capacity. Owner: VEGA. Provides and exports: SUPPLY_CAPACITY_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';
import { SUPPLY_CAPACITY_PORT } from '@muxai/contracts';
import { SupplyCapacityJobs } from '../jobs/capacity/capacity-jobs.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { CapacityInvariantsService } from './capacity-invariants.service.ts';
import { CapacityReservationsService } from './capacity-reservations.service.ts';
import { CapacityViewService } from './capacity-view.service.ts';
import { SupplyCapacityController } from './capacity.controller.ts';
import { CapacityService } from './capacity.service.ts';
import { EnforcementHoldsService } from './enforcement-holds.service.ts';
import { QuotaDefinitionsService } from './quota-definitions.service.ts';
import { SupplierReportsService } from './supplier-reports.service.ts';

@Global()
@Module({
  controllers: [SupplyCapacityController],
  providers: [
    AccountScopesService,
    QuotaDefinitionsService,
    CapacityReservationsService,
    SupplierReportsService,
    EnforcementHoldsService,
    CapacityViewService,
    CapacityInvariantsService,
    SupplyCapacityJobs,
    CapacityService,
    { provide: SUPPLY_CAPACITY_PORT, useExisting: CapacityService },
  ],
  exports: [SUPPLY_CAPACITY_PORT],
})
export class SupplyCapacityModule {}
