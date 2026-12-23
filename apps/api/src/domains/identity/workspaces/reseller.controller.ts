import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import {
  adminInvitationRequestSchema,
  createCustomerRequestSchema,
  type AdminInvitationRequest,
  type ApiData,
  type CreateCustomerRequest,
  type CreatedCustomer,
  type CreatedInvitation,
  type Principal,
  type ResellerCustomerDto,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireReseller, RequireSecondFactor } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { ResellerService } from './reseller.service.ts';

@RequireReseller()
@Controller('api/reseller/customers')
export class ResellerCustomerController {
  constructor(private readonly resellers: ResellerService) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<ApiData<ResellerCustomerDto[]>> {
    return { data: await this.resellers.listCustomers(principal.workspaceId) };
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createCustomerRequestSchema)) body: CreateCustomerRequest,
  ): Promise<ApiData<CreatedCustomer>> {
    return { data: await this.resellers.createCustomer(asSession(principal), body) };
  }

  @RequireSecondFactor()
  @Post(':id/admin-invitation')
  async invite(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(adminInvitationRequestSchema)) body: AdminInvitationRequest,
  ): Promise<ApiData<CreatedInvitation>> {
    return { data: await this.resellers.replaceAdminInvitation(asSession(principal), id, body.email) };
  }
}
