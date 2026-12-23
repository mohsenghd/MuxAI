import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  beginSecondFactorSchema,
  disableSecondFactorSchema,
  secondFactorCodeRequestSchema,
  type ApiData,
  type BeginSecondFactor,
  type DisableSecondFactor,
  type Principal,
  type RecoveryCodesDto,
  type SecondFactorCodeRequest,
  type SecondFactorDto,
  type SecondFactorEnrolmentDto,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, WorkspaceOptional } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { clientInfo } from './client-info.ts';
import { SecondFactorService } from './second-factor.service.ts';

@WorkspaceOptional()
@Controller('api/me/second-factor')
export class SecondFactorController {
  constructor(private readonly factor: SecondFactorService) {}

  @Get()
  async status(@CurrentPrincipal() principal: Principal): Promise<ApiData<SecondFactorDto>> {
    return { data: await this.factor.status(asSession(principal)) };
  }

  @Post('enrolment')
  @HttpCode(200)
  async begin(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(beginSecondFactorSchema)) body: BeginSecondFactor,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<SecondFactorEnrolmentDto>> {
    return { data: await this.factor.begin(asSession(principal), body.password, clientInfo(request)) };
  }

  @Post('confirm')
  @HttpCode(200)
  async confirm(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(secondFactorCodeRequestSchema)) body: SecondFactorCodeRequest,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<RecoveryCodesDto>> {
    return { data: await this.factor.confirm(asSession(principal), body.code, clientInfo(request)) };
  }

  @Post('verify')
  @HttpCode(200)
  async verify(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(secondFactorCodeRequestSchema)) body: SecondFactorCodeRequest,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<SecondFactorDto>> {
    return { data: await this.factor.verify(asSession(principal), body.code, clientInfo(request)) };
  }

  @Post('recovery-codes')
  @HttpCode(200)
  async replaceRecoveryCodes(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(secondFactorCodeRequestSchema)) body: SecondFactorCodeRequest,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<RecoveryCodesDto>> {
    return { data: await this.factor.replaceRecoveryCodes(asSession(principal), body.code, clientInfo(request)) };
  }

  @Post('disable')
  @HttpCode(200)
  async disable(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(disableSecondFactorSchema)) body: DisableSecondFactor,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<SecondFactorDto>> {
    return { data: await this.factor.disable(asSession(principal), body, clientInfo(request)) };
  }
}
