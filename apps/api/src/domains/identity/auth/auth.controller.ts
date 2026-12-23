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

@Controller('api')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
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
      { ip: request.ip, userAgent: request.headers['user-agent'] ?? null },
      request.cookies[SESSION_COOKIE],
    );
    reply.setCookie(SESSION_COOKIE, token, {
      ...this.cookieOptions(),
      maxAge: this.env.SESSION_ABSOLUTE_HOURS * 3600,
    });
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
    reply.clearCookie(SESSION_COOKIE, this.cookieOptions());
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

  private cookieOptions() {
    return {
      path: '/',
      httpOnly: true,
      sameSite: 'lax' as const,
      secure: this.env.WEB_ORIGIN.startsWith('https:'),
    };
  }
}
