// Seam between the guard and the identity domain. The identity domain provides the real
// implementation (cookie session + CSRF, API key verification). Tests of other domains
// override this provider with a fake that returns a fixed principal.
import { Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { ApiKeyPrincipal, SessionPrincipal } from '@muxai/contracts';

@Injectable()
export abstract class PrincipalResolver {
  /** Resolve the session principal, or null when unauthenticated. May throw AppError (e.g. CSRF). */
  abstract resolveSession(request: FastifyRequest): Promise<SessionPrincipal | null>;
  /** Resolve the API key principal, or null when the key is missing, unknown, revoked or expired. */
  abstract resolveApiKey(request: FastifyRequest): Promise<ApiKeyPrincipal | null>;
  /** True for a platform operator without the second factor that operators must have here. */
  mustEnrolSecondFactor(_principal: SessionPrincipal): Promise<boolean> {
    return Promise.resolve(false);
  }
  /** False when the user has a second factor and this session lacks a recent proof of it. */
  hasProvenSecondFactor(_principal: SessionPrincipal): Promise<boolean> {
    return Promise.resolve(true);
  }
}

/** Test default for module graphs without the identity domain: nobody is authenticated. */
@Injectable()
export class DenyAllPrincipalResolver extends PrincipalResolver {
  async resolveSession(): Promise<SessionPrincipal | null> {
    return null;
  }
  async resolveApiKey(): Promise<ApiKeyPrincipal | null> {
    return null;
  }
}
