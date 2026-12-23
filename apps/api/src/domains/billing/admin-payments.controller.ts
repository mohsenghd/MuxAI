// Operator payment decisions.
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  adminPaymentsQuerySchema,
  rejectPaymentRequestSchema,
  type AdminPaymentsQuery,
  type Principal,
  type RejectPaymentRequest,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireOperator } from '../../common/auth/decorators.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { PaymentsService } from './payments/payments.service.ts';

@RequireOperator()
@Controller('api/admin/payments')
export class AdminPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  list(@Query(new ZodPipe(adminPaymentsQuerySchema)) query: AdminPaymentsQuery) {
    return this.payments.listForOperator(query);
  }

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
    @Body(new ZodPipe(rejectPaymentRequestSchema)) body: RejectPaymentRequest,
  ) {
    return { data: await this.payments.reject(asSession(principal), id, body.reason) };
  }
}
