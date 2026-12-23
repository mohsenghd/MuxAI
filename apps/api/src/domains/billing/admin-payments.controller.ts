// Operator payment decisions.
import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  adminPaymentsQuerySchema,
  parseNanoUsd,
  refundRequestSchema,
  rejectPaymentRequestSchema,
  type AdminPaymentsQuery,
  type Principal,
  type RefundRequest,
  type RejectPaymentRequest,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../common/auth/decorators.ts';
import { sendFile } from '../../common/downloads/send-file.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { OperatorTextPipe } from '../../common/http/operator-text.pipe.ts';
import { AdminBillingService } from './admin/admin-billing.service.ts';
import { CorrectionsService } from './corrections/corrections.service.ts';
import { PaymentsService } from './payments/payments.service.ts';

@RequireOperator()
@Controller('api/admin/payments')
export class AdminPaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly corrections: CorrectionsService,
    private readonly admin: AdminBillingService,
  ) {}

  @Get()
  list(@Query(new ZodPipe(adminPaymentsQuerySchema)) query: AdminPaymentsQuery) {
    return this.payments.listForOperator(query);
  }

  @Get(':id/invoice')
  async invoice(@Param('id') id: string) {
    return { data: await this.payments.invoice(null, id) };
  }

  @Get(':id/proof')
  async downloadProof(@Param('id') id: string, @Res() reply: FastifyReply) {
    await sendFile(reply, await this.payments.readProof(null, id));
  }

  @RequireSecondFactor()
  @HttpCode(200)
  @Post(':id/refund')
  async refund(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(refundRequestSchema)) body: RefundRequest,
  ) {
    const { id: transactionId } = await this.corrections.refundPayment(asSession(principal), id, {
      ...body,
      amount: parseNanoUsd(body.amount),
    });
    return { data: await this.admin.transaction(transactionId) };
  }

  @RequireSecondFactor()
  @HttpCode(200)
  @Post(':id/approve')
  async approve(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.payments.approve(asSession(principal), id) };
  }

  @HttpCode(200)
  @Post(':id/reject')
  async reject(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(rejectPaymentRequestSchema)) body: RejectPaymentRequest,
  ) {
    return { data: await this.payments.reject(asSession(principal), id, body.reason) };
  }
}
