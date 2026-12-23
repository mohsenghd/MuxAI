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
import { ActivityService } from '../activity/activity.service.ts';
import { ApiKeyVerifier } from '../api-keys/api-key-verifier.ts';
import { SecondFactorService } from './second-factor.service.ts';
import { SessionService } from './session.service.ts';

@Injectable()
export class IdentityPrincipalResolver extends PrincipalResolver {
  constructor(
    private readonly sessions: SessionService,
    private readonly apiKeys: ApiKeyVerifier,
    private readonly activity: ActivityService,
    private readonly prisma: PrismaService,
    private readonly secondFactor: SecondFactorService,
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
      assertCsrfToken(request, (sent) => this.sessions.acceptsCsrf(session, sent));
    }

    const membership = session.activeWorkspaceId
      ? await this.prisma.client.membership.findUnique({
          where: { workspaceId_userId: { workspaceId: session.activeWorkspaceId, userId: session.userId } },
          include: { workspace: { select: { status: true, isReseller: true } } },
        })
      : null;
    const active = membership?.status === 'ACTIVE' && membership.workspace.status === 'ACTIVE' ? membership : null;
    const principal: SessionPrincipal = {
      kind: 'session',
      userId: session.userId,
      sessionId: session.id,
      workspaceId: active?.workspaceId ?? NO_WORKSPACE_ID,
      role: active?.role ?? 'MEMBER',
      isPlatformOperator: session.user.isPlatformOperator,
      workspaceIsReseller: active?.workspace.isReseller ?? false,
    };
    this.activity.record(principal);
    return principal;
  }

  override mustEnrolSecondFactor(principal: SessionPrincipal): Promise<boolean> {
    return this.secondFactor.mustEnrol(principal);
  }

  override hasProvenSecondFactor(principal: SessionPrincipal): Promise<boolean> {
    return this.secondFactor.isProven(principal);
  }

  async resolveApiKey(request: FastifyRequest): Promise<ApiKeyPrincipal | null> {
    const presented = extractApiKey(request);
    const principal = presented ? await this.apiKeys.verify(presented) : null;
    if (principal) this.activity.record({ workspaceId: principal.workspaceId, userId: principal.ownerUserId });
    return principal;
  }
}

/**
 * Accepted locations, in order: `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, and `?key=`
 * on the Gemini dialect only, whose own clients send it. URLs end up in histories and proxy logs.
 * SDKs may fill more than one with placeholders, so the first MuxAI-shaped value wins.
 */
function extractApiKey(request: FastifyRequest): string | null {
  const { authorization } = request.headers;
  const bearer = authorization ? /^Bearer +(\S+)$/i.exec(authorization)?.[1] : undefined;
  // The matched route, not the raw URL, which has many spellings.
  const isGemini = request.routeOptions.url?.startsWith('/v1beta/') ?? false;
  const query = isGemini ? (request.query as Record<string, unknown> | undefined) : undefined;
  const candidates = [bearer, request.headers['x-api-key'], request.headers['x-goog-api-key'], query?.key];
  return candidates.find((v): v is string => typeof v === 'string' && v.startsWith('mux_')) ?? null;
}
