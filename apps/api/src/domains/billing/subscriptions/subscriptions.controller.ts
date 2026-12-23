import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  assignSeatRequestSchema,
  createSubscriptionRequestSchema,
  formatNanoUsd,
  renewSubscriptionRequestSchema,
  type AssignSeatRequest,
  type CreateSubscriptionRequest,
  type Principal,
  type RenewSubscriptionRequest,
  type SessionPrincipal,
  type SubscriptionAllowanceDto,
  type SubscriptionCheckoutDto,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PaymentsService } from '../payments/payments.service.ts';
import { EntitlementService } from './entitlement.service.ts';
import { PlansService } from './plans.service.ts';
import { SubscriptionsService, type Checkout } from './subscriptions.service.ts';

@Controller('api/subscriptions')
export class SubscriptionsController {
  constructor(
    private readonly subscriptions: SubscriptionsService,
    private readonly plans: PlansService,
    private readonly entitlements: EntitlementService,
    private readonly payments: PaymentsService,
  ) {}

  @Get('allowance')
  async allowance(
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ data: SubscriptionAllowanceDto | null }> {
    const info = await this.entitlements.getAllowance(principal);
    if (!info) return { data: null };
    return {
      data: {
        ...info,
        limit: formatNanoUsd(info.limit),
        consumed: formatNanoUsd(info.consumed),
        reserved: formatNanoUsd(info.reserved),
        remaining: formatNanoUsd(info.remaining),
      },
    };
  }

  @Get('plans')
  async listPlans() {
    return { data: await this.plans.listOnSale() };
  }

  @RequireAdmin()
  @Get()
  async list(@CurrentPrincipal() principal: Principal) {
    return { data: await this.subscriptions.list(asSession(principal)) };
  }

  @RequireAdmin()
  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createSubscriptionRequestSchema)) body: CreateSubscriptionRequest,
  ) {
    const session = asSession(principal);
    return {
      data: await this.toCheckoutDto(session, await this.subscriptions.checkout(session, body)),
    };
  }

  @RequireAdmin()
  @Get(':id')
  async get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.subscriptions.get(asSession(principal), id) };
  }

  @RequireAdmin()
  @Post(':id/renew')
  async renew(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(renewSubscriptionRequestSchema)) body: RenewSubscriptionRequest,
  ) {
    const session = asSession(principal);
    const checkout = await this.subscriptions.renew(
      session,
      session.workspaceId,
      id,
      body.interval,
    );
    return { data: await this.toCheckoutDto(session, checkout) };
  }

  @RequireAdmin()
  @HttpCode(200)
  @Post(':id/cancel')
  async cancel(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.subscriptions.cancel(asSession(principal), id) };
  }

  @RequireAdmin()
  @HttpCode(200)
  @Post(':id/seats/:seatId/assign')
  async assign(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('seatId') seatId: string,
    @Body(new ZodPipe(assignSeatRequestSchema)) body: AssignSeatRequest,
  ) {
    return {
      data: await this.subscriptions.assignSeat(asSession(principal), id, seatId, body.userId),
    };
  }

  @RequireAdmin()
  @HttpCode(200)
  @Post(':id/seats/:seatId/unassign')
  async unassign(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('seatId') seatId: string,
  ) {
    return { data: await this.subscriptions.unassignSeat(asSession(principal), id, seatId) };
  }

  private async toCheckoutDto(
    principal: SessionPrincipal,
    checkout: Checkout,
  ): Promise<SubscriptionCheckoutDto> {
    return {
      subscription: await this.subscriptions.get(principal, checkout.subscriptionId),
      payment: await this.payments.withParties(checkout.payment),
    };
  }
}
