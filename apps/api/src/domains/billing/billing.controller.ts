// Customer billing endpoints. The workspace always comes from the principal.
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  createPaymentRequestSchema,
  pageQuerySchema,
  submitPaymentRequestSchema,
  type CreatePaymentRequest,
  type PageQuery,
  type Principal,
  type SubmitPaymentRequest,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin } from '../../common/auth/decorators.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { PaymentsService } from './payments/payments.service.ts';
import { WalletReportsService } from './reports/wallet-reports.service.ts';

@Controller('api/billing')
export class BillingController {
  constructor(
    private readonly reports: WalletReportsService,
    private readonly payments: PaymentsService,
  ) {}

  @Get('wallet')
  async wallet(@CurrentPrincipal() principal: Principal) {
    return { data: await this.reports.wallet(asSession(principal)) };
  }

  @Get('overview')
  async overview(@CurrentPrincipal() principal: Principal) {
    return { data: await this.reports.overview(asSession(principal)) };
  }

  @Get('usage')
  usage(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ) {
    return this.reports.usage(asSession(principal), query);
  }

  @RequireAdmin()
  @Get('transactions')
  transactions(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ) {
    return this.reports.transactions(asSession(principal), query);
  }

  @RequireAdmin()
  @Get('payments')
  listPayments(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ) {
    return this.payments.list(asSession(principal), query);
  }

  @RequireAdmin()
  @Post('payments')
  async createPayment(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createPaymentRequestSchema)) body: CreatePaymentRequest,
  ) {
    return { data: await this.payments.create(asSession(principal), body) };
  }

  @RequireAdmin()
  @Get('payments/:id')
  async getPayment(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.payments.get(asSession(principal), id) };
  }

  @RequireAdmin()
  @HttpCode(200)
  @Post('payments/:id/submit')
  async submitPayment(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(submitPaymentRequestSchema)) body: SubmitPaymentRequest,
  ) {
    return { data: await this.payments.submit(asSession(principal), id, body.bankReference) };
  }
}
