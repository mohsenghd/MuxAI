import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Env } from '@muxai/config';
import {
  loginRequestSchema,
  SESSION_COOKIE,
  switchWorkspaceRequestSchema,
  type ApiData,
  type LoginRequest,
  type MeResponse,
  type Principal,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, Public, WorkspaceOptional } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { assertTrustedOrigin } from '../../../common/security/csrf.ts';
import { ENV } from '../../../common/tokens.ts';
import { AuthService } from './auth.service.ts';
import { clientInfo } from './client-info.ts';
import { SessionCookies } from './session-cookies.ts';

@Controller('api')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookies: SessionCookies,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Public()
  @Post('auth/login')
  @HttpCode(200)
  async login(
    @Body(new ZodPipe(loginRequestSchema)) body: LoginRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ApiData<MeResponse>> {
    assertTrustedOrigin(request, this.env.WEB_ORIGIN);
    const { token, me } = await this.auth.login(
      body,
      clientInfo(request),
      request.cookies[SESSION_COOKIE],
    );
    this.cookies.set(reply, token);
    return { data: me };
  }

  @WorkspaceOptional()
  @Post('auth/logout')
  @HttpCode(200)
  async logout(
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ApiData<{ ok: true }>> {
    await this.auth.logout(asSession(principal));
    this.cookies.clear(reply);
    return { data: { ok: true } };
  }

  @WorkspaceOptional()
  @Get('me')
  async me(@CurrentPrincipal() principal: Principal): Promise<ApiData<MeResponse>> {
    return { data: await this.auth.me(asSession(principal)) };
  }

  @WorkspaceOptional()
  @Post('me/active-workspace')
  @HttpCode(200)
  async switchWorkspace(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(switchWorkspaceRequestSchema)) body: { workspaceId: string },
  ): Promise<ApiData<MeResponse>> {
    return { data: await this.auth.switchWorkspace(asSession(principal), body.workspaceId) };
  }
}
