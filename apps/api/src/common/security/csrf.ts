// CSRF defence for the cookie-authenticated surface: SameSite=Lax cookie, Origin check and a
// per-session token in a custom header.
import type { FastifyRequest } from 'fastify';
import { AppError, CSRF_HEADER } from '@muxai/contracts';
import { constantTimeEqual } from './crypto.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isStateChanging(request: FastifyRequest): boolean {
  return !SAFE_METHODS.has(request.method);
}

/**
 * Browsers attach Origin to every cross-origin and every non-GET request, so a mismatch is a
 * forged request. A missing header means a non-browser client, which cannot be a CSRF victim.
 */
export function assertTrustedOrigin(request: FastifyRequest, webOrigin: string): void {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== new URL(webOrigin).origin) {
    throw new AppError(403, 'ORIGIN_NOT_ALLOWED', 'Request origin is not allowed');
  }
}

export function assertCsrfToken(request: FastifyRequest, expected: string): void {
  const header = request.headers[CSRF_HEADER];
  if (typeof header !== 'string' || !constantTimeEqual(header, expected)) {
    throw new AppError(403, 'CSRF_INVALID', 'Missing or invalid CSRF token');
  }
}
