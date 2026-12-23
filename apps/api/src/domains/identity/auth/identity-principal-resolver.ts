// The real PrincipalResolver. Role, status and reseller capability are read from the database on
// every request, so suspension and demotion take effect immediately.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Env } from '@muxai/config';
import { SESSION_COOKIE, type ApiKeyPrincipal, type SessionPrincipal } from '@muxai/contracts';
import { NO_WORKSPACE_ID } from '../../../common/auth/decorators.ts';
import { PrincipalResolver } from '../../../common/auth/principal-resolver.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { assertCsrfToken, assertTrustedOrigin, isStateChanging } from '../../../common/security/csrf.ts';
import { ENV } from '../../../common/tokens.ts';
import { ApiKeyVerifier } from '../api-keys/api-key-verifier.ts';
import { SessionService } from './session.service.ts';

@Injectable()
export class IdentityPrincipalResolver extends PrincipalResolver {
  constructor(
    private readonly sessions: SessionService,
    private readonly apiKeys: ApiKeyVerifier,
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {
    super();
  }

  async resolveSession(request: FastifyRequest): Promise<SessionPrincipal | null> {
    const token = request.cookies?.[SESSION_COOKIE];
    if (!token) return null;
    const session = await this.sessions.resolve(token);
    if (!session) return null;
    if (isStateChanging(request)) {
      assertTrustedOrigin(request, this.env.WEB_ORIGIN);
      assertCsrfToken(request, session.csrfSecret);
    }

    const membership = session.activeWorkspaceId
      ? await this.prisma.client.membership.findUnique({
          where: { workspaceId_userId: { workspaceId: session.activeWorkspaceId, userId: session.userId } },
          include: { workspace: { select: { status: true, isReseller: true } } },
        })
      : null;
    const active = membership?.status === 'ACTIVE' && membership.workspace.status === 'ACTIVE' ? membership : null;
    return {
      kind: 'session',
      userId: session.userId,
      sessionId: session.id,
      workspaceId: active?.workspaceId ?? NO_WORKSPACE_ID,
      role: active?.role ?? 'MEMBER',
      isPlatformOperator: session.user.isPlatformOperator,
      workspaceIsReseller: active?.workspace.isReseller ?? false,
    };
  }

  async resolveApiKey(request: FastifyRequest): Promise<ApiKeyPrincipal | null> {
    const presented = extractApiKey(request);
    return presented ? this.apiKeys.verify(presented) : null;
  }
}

/**
 * Accepted locations, in order: `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, `?key=`.
 * SDKs may fill more than one with placeholders, so the first MuxAI-shaped value wins.
 */
function extractApiKey(request: FastifyRequest): string | null {
  const { authorization } = request.headers;
  const bearer = authorization ? /^Bearer +(\S+)$/i.exec(authorization)?.[1] : undefined;
  const query = request.query as Record<string, unknown> | undefined;
  const candidates = [bearer, request.headers['x-api-key'], request.headers['x-goog-api-key'], query?.key];
  return candidates.find((v): v is string => typeof v === 'string' && v.startsWith('mux_')) ?? null;
}
