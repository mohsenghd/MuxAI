// Supply economics. Owner: TERRA. Provides and exports: SUPPLY_COST_PORT.
// Global, like every domain module: other areas and domains inject the port by token. The exported
// service classes are for the seed, jobs and tests, which run inside the application context.
import { Global, Module } from '@nestjs/common';
import { SUPPLY_COST_PORT } from '@muxai/contracts';
import { AccountEconomicsService } from './account-economics.service.ts';
import { CostRatesService } from './cost-rates.service.ts';
import { SupplyEconomicsController } from './economics.controller.ts';
import { ExpenseBook } from './expense-book.ts';
import { ExpensesService } from './expenses.service.ts';
import { ProcurementReconciliationService } from './procurement-reconciliation.service.ts';
import { SupplyCostService } from './supply-cost.service.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

const services = [
  ExpenseBook,
  SupplyDirectoryLookup,
  SupplyCostService,
  ExpensesService,
  CostRatesService,
  AccountEconomicsService,
  ProcurementReconciliationService,
];

@Global()
@Module({
  controllers: [SupplyEconomicsController],
  providers: [...services, { provide: SUPPLY_COST_PORT, useExisting: SupplyCostService }],
  exports: [...services, SUPPLY_COST_PORT],
})
export class SupplyEconomicsModule {}
