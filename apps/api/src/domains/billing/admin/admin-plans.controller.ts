import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import {
  adminSubscriptionsQuerySchema,
  planInputSchema,
  planStatusRequestSchema,
  reasonRequestSchema,
  type AdminSubscriptionsQuery,
  type PlanInput,
  type PlanStatusRequest,
  type Principal,
  type ReasonRequest,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { PlansService } from '../subscriptions/plans.service.ts';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.ts';

/** Taking a plan off sale has to work at once; whatever is not exactly that asks for the proof. */
const putsOnSale = (body: unknown): boolean =>
  (body as { active?: unknown } | null | undefined)?.active !== false;

@RequireOperator()
@Controller('api/admin')
export class AdminPlansController {
  constructor(
    private readonly plans: PlansService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  @Get('plans')
  async list() {
    return { data: await this.plans.listForOperator() };
  }

  @RequireSecondFactor()
  @Post('plans')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(planInputSchema)) body: PlanInput,
  ) {
    return { data: await this.plans.create(asSession(principal), body) };
  }

  @RequireSecondFactor()
  @Put('plans/:id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(planInputSchema)) body: PlanInput,
  ) {
    return { data: await this.plans.update(asSession(principal), id, body) };
  }

  @RequireSecondFactor(putsOnSale)
  @HttpCode(200)
  @Post('plans/:id/status')
  async setStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(planStatusRequestSchema)) body: PlanStatusRequest,
  ) {
    return { data: await this.plans.setStatus(asSession(principal), id, body.active) };
  }

  @Get('subscriptions')
  listSubscriptions(
    @Query(new ZodPipe(adminSubscriptionsQuerySchema)) query: AdminSubscriptionsQuery,
  ) {
    return this.subscriptions.listForOperator(query);
  }

  @HttpCode(200)
  @Post('subscriptions/:id/cancel')
  async cancelSubscription(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(reasonRequestSchema)) body: ReasonRequest,
  ) {
    return { data: await this.subscriptions.cancelNow(asSession(principal), id, body.reason) };
  }
}
