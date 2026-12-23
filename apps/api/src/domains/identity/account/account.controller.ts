import { Body, Controller, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  changePasswordRequestSchema,
  invitationTokenSchema,
  updateProfileRequestSchema,
  type ApiData,
  type ChangePasswordRequest,
  type InvitationToken,
  type MeResponse,
  type Principal,
  type SessionDto,
  type UpdateProfileRequest,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, WorkspaceOptional } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { clientInfo } from '../auth/client-info.ts';
import { InvitationService } from '../invitations/invitation.service.ts';
import { AccountService } from './account.service.ts';

@WorkspaceOptional()
@Controller('api/me')
export class AccountController {
  constructor(
    private readonly account: AccountService,
    private readonly invitations: InvitationService,
  ) {}

  @Patch()
  async updateProfile(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(updateProfileRequestSchema)) body: UpdateProfileRequest,
  ): Promise<ApiData<MeResponse>> {
    return { data: await this.account.updateProfile(asSession(principal), body) };
  }

  @Post('password')
  @HttpCode(200)
  async changePassword(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(changePasswordRequestSchema)) body: ChangePasswordRequest,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<{ ok: true }>> {
    await this.account.changePassword(asSession(principal), body, clientInfo(request));
    return { data: { ok: true } };
  }

  @Get('sessions')
  async listSessions(@CurrentPrincipal() principal: Principal): Promise<ApiData<SessionDto[]>> {
    return { data: await this.account.listSessions(asSession(principal)) };
  }

  @Post('sessions/revoke-others')
  @HttpCode(200)
  async revokeOthers(@CurrentPrincipal() principal: Principal): Promise<ApiData<{ revoked: number }>> {
    return { data: { revoked: await this.account.revokeOtherSessions(asSession(principal)) } };
  }

  @Post('sessions/:id/revoke')
  @HttpCode(200)
  async revokeSession(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<{ ok: true }>> {
    await this.account.revokeSession(asSession(principal), id);
    return { data: { ok: true } };
  }

  @Post('invitations/accept')
  @HttpCode(200)
  async acceptInvitation(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(invitationTokenSchema)) body: InvitationToken,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<MeResponse>> {
    return { data: await this.invitations.acceptAsUser(body.token, asSession(principal), clientInfo(request)) };
  }
}
