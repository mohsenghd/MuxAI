// Supply capacity. Owner: VEGA. Provides and exports: SUPPLY_CAPACITY_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';
import { SUPPLY_CAPACITY_PORT } from '@muxai/contracts';
import { SupplyCapacityJobs } from '../jobs/capacity/capacity-jobs.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { AccountStateService } from './account-state.service.ts';
import { AuthorsService } from './authors.service.ts';
import { BalanceThresholdsService } from './balance-thresholds.service.ts';
import { CapacityInvariantsService } from './capacity-invariants.service.ts';
import { CapacityReservationsService } from './capacity-reservations.service.ts';
import { CapacityUsageService } from './capacity-usage.service.ts';
import { CapacityViewService } from './capacity-view.service.ts';
import { SupplyCapacityController } from './capacity.controller.ts';
import { CapacityService } from './capacity.service.ts';
import { EnforcementHoldsService } from './enforcement-holds.service.ts';
import { OverageViewService } from './overage-view.service.ts';
import { SupplyOverageController } from './overage.controller.ts';
import { OverageService } from './overage.service.ts';
import { OverflowCapsService } from './overflow-caps.service.ts';
import { QuotaDefinitionsService } from './quota-definitions.service.ts';
import { QuotaSyncService } from './quota-sync.service.ts';
import { SellerStopsService } from './seller-stops.service.ts';
import { SupplierReportsService } from './supplier-reports.service.ts';

@Global()
@Module({
  controllers: [SupplyCapacityController, SupplyOverageController],
  providers: [
    AccountScopesService,
    AccountStateService,
    AuthorsService,
    QuotaDefinitionsService,
    CapacityReservationsService,
    OverageService,
    OverageViewService,
    SellerStopsService,
    OverflowCapsService,
    BalanceThresholdsService,
    SupplierReportsService,
    EnforcementHoldsService,
    CapacityViewService,
    CapacityUsageService,
    QuotaSyncService,
    CapacityInvariantsService,
    SupplyCapacityJobs,
    CapacityService,
    { provide: SUPPLY_CAPACITY_PORT, useExisting: CapacityService },
  ],
  exports: [SUPPLY_CAPACITY_PORT],
})
export class SupplyCapacityModule {}
