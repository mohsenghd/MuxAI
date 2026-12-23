import { Inject, Injectable } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { Env } from '@muxai/config';
import { SESSION_COOKIE } from '@muxai/contracts';
import { ENV } from '../../../common/tokens.ts';

@Injectable()
export class SessionCookies {
  constructor(@Inject(ENV) private readonly env: Env) {}

  set(reply: FastifyReply, token: string): void {
    reply.setCookie(SESSION_COOKIE, token, { ...this.options(), maxAge: this.env.SESSION_ABSOLUTE_HOURS * 3600 });
  }

  clear(reply: FastifyReply): void {
    reply.clearCookie(SESSION_COOKIE, this.options());
  }

  private options() {
    return {
      path: '/',
      httpOnly: true,
      sameSite: 'lax' as const,
      // Browsers treat http://localhost as secure, so a local production build still signs in.
      secure: this.env.NODE_ENV === 'production' || this.env.WEB_ORIGIN.startsWith('https:'),
    };
  }
}
