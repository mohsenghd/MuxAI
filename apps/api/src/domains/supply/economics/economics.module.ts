// Supply economics. Owner: TERRA. Provides and exports: SUPPLY_COST_PORT, SUPPLY_FINANCIALS_PORT,
// SUPPLY_BALANCE_PORT.
// Global, like every domain module: other areas and domains inject the port by token. The exported
// service classes are for the seed, jobs and tests, which run inside the application context.
import { Global, Module } from '@nestjs/common';
import { SUPPLY_COST_PORT } from '@muxai/contracts';
import { MARGIN_WATCH_PORT, SUPPLY_FINANCIALS_PORT } from '../../billing/supply-ports.ts';
import { SupplyEconomicsJobs } from '../jobs/economics/economics-jobs.ts';
import { AccountEconomicsService } from './account-economics.service.ts';
import { AccountUsageService } from './account-usage.service.ts';
import { AllocationsService } from './allocations.service.ts';
import { SUPPLY_BALANCE_PORT } from './balance-port.ts';
import { SupplyCapacityLookup } from './capacity-view.ts';
import { CostExposureService } from './cost-exposure.service.ts';
import { CostRatesService } from './cost-rates.service.ts';
import { SupplyEconomicsController } from './economics.controller.ts';
import { ExpenseBook } from './expense-book.ts';
import { ExpensesService } from './expenses.service.ts';
import { SupplyFiguresService } from './figures.ts';
import { MarginBreachesService } from './margin-breaches.service.ts';
import { SupplyOverviewService } from './overview.service.ts';
import { ProcurementPlanService } from './procurement-plan.service.ts';
import { ProcurementReconciliationService } from './procurement-reconciliation.service.ts';
import { SellerBalancesService } from './seller-balances.service.ts';
import { ServiceFactsLookup } from './service-facts.ts';
import { SupplySummaryService } from './summary.service.ts';
import { SupplyCostService } from './supply-cost.service.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';
import { TermRatesService } from './term-rates.service.ts';
import { ThreeWayService } from './three-way.service.ts';

const services = [
  ExpenseBook,
  SupplyDirectoryLookup,
  SupplyCapacityLookup,
  AccountUsageService,
  SupplyFiguresService,
  ServiceFactsLookup,
  TermRatesService,
  SupplyCostService,
  ExpensesService,
  MarginBreachesService,
  CostRatesService,
  AllocationsService,
  AccountEconomicsService,
  SupplySummaryService,
  SupplyOverviewService,
  ProcurementPlanService,
  ProcurementReconciliationService,
  SellerBalancesService,
  CostExposureService,
  ThreeWayService,
  SupplyEconomicsJobs,
];

@Global()
@Module({
  controllers: [SupplyEconomicsController],
  providers: [
    ...services,
    { provide: SUPPLY_COST_PORT, useExisting: SupplyCostService },
    { provide: SUPPLY_BALANCE_PORT, useExisting: SellerBalancesService },
    { provide: SUPPLY_FINANCIALS_PORT, useExisting: SupplySummaryService },
    { provide: MARGIN_WATCH_PORT, useExisting: MarginBreachesService },
  ],
  exports: [
    ...services,
    SUPPLY_COST_PORT,
    SUPPLY_BALANCE_PORT,
    SUPPLY_FINANCIALS_PORT,
    MARGIN_WATCH_PORT,
  ],
})
export class SupplyEconomicsModule {}
