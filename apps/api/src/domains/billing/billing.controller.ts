// Customer billing endpoints. The workspace always comes from the principal.
import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createPaymentRequestSchema,
  datedPageQuerySchema,
  submitPaymentRequestSchema,
  type CreatePaymentRequest,
  type DatedPageQuery,
  type Principal,
  type SubmitPaymentRequest,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin } from '../../common/auth/decorators.ts';
import { sendFile } from '../../common/downloads/send-file.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { PaymentsService } from './payments/payments.service.ts';
import { readProofUpload } from './payments/proof-file.ts';
import { VolumeDiscountsService } from './pricing/volume-discounts.service.ts';
import { HoldsService } from './reports/holds.service.ts';
import { WalletReportsService } from './reports/wallet-reports.service.ts';

@Controller('api/billing')
export class BillingController {
  constructor(
    private readonly reports: WalletReportsService,
    private readonly payments: PaymentsService,
    private readonly discounts: VolumeDiscountsService,
    private readonly holds: HoldsService,
  ) {}

  @RequireAdmin()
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
    @Query(new ZodPipe(datedPageQuerySchema)) query: DatedPageQuery,
  ) {
    return this.reports.usage(asSession(principal), query);
  }

  @Get('holds')
  async listHolds(@CurrentPrincipal() principal: Principal) {
    return { data: await this.holds.list(asSession(principal)) };
  }

  @RequireAdmin()
  @Get('transactions')
  transactions(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(datedPageQuerySchema)) query: DatedPageQuery,
  ) {
    return this.reports.transactions(asSession(principal), query);
  }

  @RequireAdmin()
  @Get('payments')
  listPayments(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(datedPageQuerySchema)) query: DatedPageQuery,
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
  @Get('payments/:id/invoice')
  async invoice(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.payments.invoice(asSession(principal).workspaceId, id) };
  }

  @RequireAdmin()
  @HttpCode(200)
  @Post('payments/:id/proof')
  async uploadProof(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Req() request: FastifyRequest,
  ) {
    const file = await readProofUpload(request);
    return { data: await this.payments.attachProof(asSession(principal), id, file) };
  }

  @RequireAdmin()
  @Get('payments/:id/proof')
  async downloadProof(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Res() reply: FastifyReply,
  ) {
    await sendFile(reply, await this.payments.readProof(asSession(principal).workspaceId, id));
  }

  @RequireAdmin()
  @Get('volume-discount')
  async volumeDiscount(@CurrentPrincipal() principal: Principal) {
    return { data: await this.discounts.own(asSession(principal).workspaceId) };
  }

  @RequireAdmin()
  @Get('lots')
  async lots(@CurrentPrincipal() principal: Principal) {
    return { data: await this.reports.lots(asSession(principal).workspaceId) };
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
