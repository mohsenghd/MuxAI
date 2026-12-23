// Unauthenticated identity endpoints. State changes still check the Origin header.
import { Body, Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Env } from '@muxai/config';
import {
  acceptInvitationRequestSchema,
  createAccessRequestSchema,
  invitationTokenSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  type AcceptInvitationRequest,
  type ApiData,
  type CreateAccessRequest,
  type InvitationPreview,
  type InvitationToken,
  type MeResponse,
  type PasswordResetConfirm,
  type PasswordResetRequest,
  type PasswordResetRequested,
} from '@muxai/contracts';
import { Public } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { assertTrustedOrigin } from '../../../common/security/csrf.ts';
import { ENV } from '../../../common/tokens.ts';
import { AccountService } from '../account/account.service.ts';
import { clientInfo } from '../auth/client-info.ts';
import { SessionCookies } from '../auth/session-cookies.ts';
import { InvitationService } from '../invitations/invitation.service.ts';
import { AccessRequestService } from './access-request.service.ts';

@Public()
@Controller('api')
export class PublicIdentityController {
  constructor(
    private readonly account: AccountService,
    private readonly invitations: InvitationService,
    private readonly accessRequests: AccessRequestService,
    private readonly cookies: SessionCookies,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post('auth/password-reset/request')
  @HttpCode(200)
  async requestReset(
    @Body(new ZodPipe(passwordResetRequestSchema)) body: PasswordResetRequest,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<PasswordResetRequested>> {
    assertTrustedOrigin(request, this.env.WEB_ORIGIN);
    return { data: await this.account.requestReset(body.email, clientInfo(request)) };
  }

  @Post('auth/password-reset/confirm')
  @HttpCode(200)
  async confirmReset(
    @Body(new ZodPipe(passwordResetConfirmSchema)) body: PasswordResetConfirm,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<{ ok: true }>> {
    assertTrustedOrigin(request, this.env.WEB_ORIGIN);
    await this.account.confirmReset(body, clientInfo(request));
    return { data: { ok: true } };
  }

  @Post('public/invitations/preview')
  @HttpCode(200)
  async previewInvitation(
    @Body(new ZodPipe(invitationTokenSchema)) body: InvitationToken,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<InvitationPreview>> {
    assertTrustedOrigin(request, this.env.WEB_ORIGIN);
    return { data: await this.invitations.preview(body.token, clientInfo(request)) };
  }

  @Post('public/invitations/accept')
  @HttpCode(200)
  async acceptInvitation(
    @Body(new ZodPipe(acceptInvitationRequestSchema)) body: AcceptInvitationRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ApiData<MeResponse>> {
    assertTrustedOrigin(request, this.env.WEB_ORIGIN);
    const { token, me } = await this.invitations.acceptAsNewUser(body, clientInfo(request));
    this.cookies.set(reply, token);
    return { data: me };
  }

  @Post('public/access-requests')
  async requestAccess(
    @Body(new ZodPipe(createAccessRequestSchema)) body: CreateAccessRequest,
    @Req() request: FastifyRequest,
  ): Promise<ApiData<{ ok: true }>> {
    assertTrustedOrigin(request, this.env.WEB_ORIGIN);
    await this.accessRequests.submit(body, clientInfo(request));
    return { data: { ok: true } };
  }
}
