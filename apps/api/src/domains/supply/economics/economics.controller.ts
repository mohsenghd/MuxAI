import { Body, Controller, Get, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CLOCK,
  createSupplyCostRateSchema,
  formatNanoUsd,
  recordSupplyExpenseSchema,
  reverseSupplyExpenseSchema,
  supplyAccountEconomicsQuerySchema,
  supplyAllocationQuerySchema,
  supplyCostRateQuerySchema,
  supplyEconomicsSummaryQuerySchema,
  supplyExpenseQuerySchema,
  supplyMarginBreachQuerySchema,
  supplyProcurementPlanQuerySchema,
  supplyThreeWayQuerySchema,
  type Clock,
  type CreateSupplyCostRate,
  type Principal,
  type RecordSupplyExpense,
  type ReverseSupplyExpense,
  type SupplyAccountEconomicsQuery,
  type SupplyAllocationQuery,
  type SupplyCostRateQuery,
  type SupplyEconomicsSummaryQuery,
  type SupplyExpenseQuery,
  type SupplyMarginBreachQuery,
  type SupplyProcurementPlanQuery,
  type SupplyReconciliationDto,
  type SupplyThreeWayQuery,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { AccountEconomicsService } from './account-economics.service.ts';
import { AllocationsService } from './allocations.service.ts';
import { CostExposureService } from './cost-exposure.service.ts';
import { CostRatesService } from './cost-rates.service.ts';
import { ExpensesService } from './expenses.service.ts';
import { MarginBreachesService } from './margin-breaches.service.ts';
import { SupplyOverviewService } from './overview.service.ts';
import { ProcurementPlanService } from './procurement-plan.service.ts';
import { ProcurementReconciliationService } from './procurement-reconciliation.service.ts';
import { SupplySummaryService } from './summary.service.ts';
import { ThreeWayService } from './three-way.service.ts';

@RequireOperator()
@Controller('api/admin/supply')
export class SupplyEconomicsController {
  constructor(
    private readonly expenses: ExpensesService,
    private readonly rates: CostRatesService,
    private readonly economics: AccountEconomicsService,
    private readonly allocations: AllocationsService,
    private readonly summaries: SupplySummaryService,
    private readonly overviews: SupplyOverviewService,
    private readonly breaches: MarginBreachesService,
    private readonly plans: ProcurementPlanService,
    private readonly reconciliation: ProcurementReconciliationService,
    private readonly exposures: CostExposureService,
    private readonly threeWay: ThreeWayService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get('expenses')
  listExpenses(@Query(new ZodPipe(supplyExpenseQuerySchema)) query: SupplyExpenseQuery) {
    return this.expenses.list(query);
  }

  @RequireSecondFactor()
  @Post('expenses')
  async recordExpense(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(recordSupplyExpenseSchema)) body: RecordSupplyExpense,
  ) {
    return { data: await this.expenses.record(asSession(principal), body) };
  }

  @RequireSecondFactor()
  @Post('expenses/:id/reverse')
  async reverseExpense(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(reverseSupplyExpenseSchema)) body: ReverseSupplyExpense,
  ) {
    return { data: await this.expenses.reverse(asSession(principal), id, body.reason) };
  }

  @Get('cost-rates')
  listRates(@Query(new ZodPipe(supplyCostRateQuerySchema)) query: SupplyCostRateQuery) {
    return this.rates.list(query);
  }

  @RequireSecondFactor()
  @Post('cost-rates')
  async createRate(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createSupplyCostRateSchema)) body: CreateSupplyCostRate,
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

  @Get('accounts/:id/exposure')
  async accountExposure(@Param('id') id: string) {
    return { data: await this.exposures.forAccount(id) };
  }

  @Get('accounts/:id/reconciliation')
  async accountReconciliation(
    @Param('id') id: string,
    @Query(new ZodPipe(supplyThreeWayQuerySchema)) query: SupplyThreeWayQuery,
  ) {
    return { data: await this.threeWay.forAccount(id, query) };
  }

  @Get('accounts/:id/allocations')
  async accountAllocations(
    @Param('id') id: string,
    @Query(new ZodPipe(supplyAllocationQuerySchema)) query: SupplyAllocationQuery,
  ) {
    return { data: await this.allocations.forAccount(id, query) };
  }

  @Get('economics/summary')
  async summary(
    @Query(new ZodPipe(supplyEconomicsSummaryQuerySchema)) query: SupplyEconomicsSummaryQuery,
  ) {
    return { data: await this.summaries.summary(query) };
  }

  @Get('overview')
  async overview() {
    return { data: await this.overviews.overview() };
  }

  @Get('margin/breaches')
  async marginBreaches(
    @Query(new ZodPipe(supplyMarginBreachQuerySchema)) query: SupplyMarginBreachQuery,
  ) {
    return { data: await this.breaches.list(query) };
  }

  @Get('procurement/plan')
  async procurementPlan(
    @Query(new ZodPipe(supplyProcurementPlanQuerySchema)) query: SupplyProcurementPlanQuery,
  ) {
    return { data: await this.plans.plan(query) };
  }

  @Get('economics/reconciliation')
  async reconcile(): Promise<{ data: SupplyReconciliationDto }> {
    const { differences, lateCosts } = await this.reconciliation.inspect();
    return {
      data: {
        ok: differences.length === 0,
        checkedAt: this.clock.now().toISOString(),
        differences,
        lateCosts: lateCosts.map((late) => ({ ...late, amount: formatNanoUsd(late.amount) })),
      },
    };
  }
}
