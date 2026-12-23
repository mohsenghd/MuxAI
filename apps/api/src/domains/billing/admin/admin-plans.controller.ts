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
import { asSession, CurrentPrincipal, RequireOperator } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PlansService } from '../subscriptions/plans.service.ts';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.ts';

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

  @Post('plans')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(planInputSchema)) body: PlanInput,
  ) {
    return { data: await this.plans.create(asSession(principal), body) };
  }

  @Put('plans/:id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(planInputSchema)) body: PlanInput,
  ) {
    return { data: await this.plans.update(asSession(principal), id, body) };
  }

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
    @Body(new ZodPipe(reasonRequestSchema)) body: ReasonRequest,
  ) {
    return { data: await this.subscriptions.cancelNow(asSession(principal), id, body.reason) };
  }
}
