import { Body, Controller, Get, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CLOCK,
  createSupplyCostRateSchema,
  recordSupplyExpenseSchema,
  reverseSupplyExpenseSchema,
  supplyAccountEconomicsQuerySchema,
  supplyCostRateQuerySchema,
  supplyExpenseQuerySchema,
  type Clock,
  type CreateSupplyCostRate,
  type Principal,
  type RecordSupplyExpense,
  type ReverseSupplyExpense,
  type SupplyAccountEconomicsQuery,
  type SupplyCostRateQuery,
  type SupplyExpenseQuery,
  type SupplyReconciliationDto,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireOperator } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { AccountEconomicsService } from './account-economics.service.ts';
import { CostRatesService } from './cost-rates.service.ts';
import { ExpensesService } from './expenses.service.ts';
import { ProcurementReconciliationService } from './procurement-reconciliation.service.ts';

@RequireOperator()
@Controller('api/admin/supply')
export class SupplyEconomicsController {
  constructor(
    private readonly expenses: ExpensesService,
    private readonly rates: CostRatesService,
    private readonly economics: AccountEconomicsService,
    private readonly reconciliation: ProcurementReconciliationService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get('expenses')
  listExpenses(@Query(new ZodPipe(supplyExpenseQuerySchema)) query: SupplyExpenseQuery) {
    return this.expenses.list(query);
  }

  @Post('expenses')
  async recordExpense(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(recordSupplyExpenseSchema)) body: RecordSupplyExpense,
  ) {
    return { data: await this.expenses.record(asSession(principal), body) };
  }

  @Post('expenses/:id/reverse')
  async reverseExpense(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(reverseSupplyExpenseSchema)) body: ReverseSupplyExpense,
  ) {
    return { data: await this.expenses.reverse(asSession(principal), id, body.reason) };
  }

  @Get('cost-rates')
  listRates(@Query(new ZodPipe(supplyCostRateQuerySchema)) query: SupplyCostRateQuery) {
    return this.rates.list(query);
  }

  @Post('cost-rates')
  async createRate(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createSupplyCostRateSchema)) body: CreateSupplyCostRate,
  ) {
    return { data: await this.rates.create(asSession(principal), body) };
  }

  @Get('accounts/:id/economics')
  async accountEconomics(
    @Param('id') id: string,
    @Query(new ZodPipe(supplyAccountEconomicsQuerySchema)) query: SupplyAccountEconomicsQuery,
  ) {
    return { data: await this.economics.forAccount(id, query) };
  }

  @Get('economics/reconciliation')
  async reconcile(): Promise<{ data: SupplyReconciliationDto }> {
    const differences = await this.reconciliation.findDifferences();
    return {
      data: {
        ok: differences.length === 0,
        checkedAt: this.clock.now().toISOString(),
        differences,
      },
    };
  }
}
