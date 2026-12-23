import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import {
  createTransferRequestSchema,
  pageQuerySchema,
  type CreateTransferRequest,
  type PageQuery,
  type Principal,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireReseller,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ResellerCreditService } from './reseller-credit.service.ts';

@RequireReseller()
@Controller('api/reseller/credit')
export class ResellerCreditController {
  constructor(private readonly reseller: ResellerCreditService) {}

  @Get()
  async overview(@CurrentPrincipal() principal: Principal) {
    return { data: await this.reseller.overview(asSession(principal)) };
  }

  @Get('customers/:id/usage')
  async usage(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.reseller.customerUsage(asSession(principal), id) };
  }

  @Get('transfers')
  transfers(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ) {
    return this.reseller.listTransfers(asSession(principal), query);
  }

  @RequireSecondFactor()
  @Post('transfers')
  async transfer(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createTransferRequestSchema)) body: CreateTransferRequest,
  ) {
    return { data: await this.reseller.transfer(asSession(principal), body) };
  }
}
