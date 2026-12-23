// Route access metadata. The global PrincipalGuard enforces these; every route is
// session-authenticated by default. Keep these exports stable: all domains use them.
import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { ApiKeyPrincipal, Principal, SessionPrincipal, WorkspaceRole } from '@muxai/contracts';

export const ACCESS_KEY = 'muxai:access';

export type AccessRule =
  | { kind: 'public' }
  /** Customer API surface: authenticated by a MuxAI API key instead of a session. */
  | { kind: 'api_key' }
  | { kind: 'session'; role?: WorkspaceRole; operator?: boolean; reseller?: boolean };

/** No authentication (health, login, public meta). */
export const Public = () => SetMetadata(ACCESS_KEY, { kind: 'public' } satisfies AccessRule);
/** `/v1` customer endpoints. Principal kind is `api_key`. */
export const ApiKeyAuth = () => SetMetadata(ACCESS_KEY, { kind: 'api_key' } satisfies AccessRule);
/** Session + workspace ADMIN. */
export const RequireAdmin = () =>
  SetMetadata(ACCESS_KEY, { kind: 'session', role: 'ADMIN' } satisfies AccessRule);
/** Session + platform operator (`/api/admin/*`). */
export const RequireOperator = () =>
  SetMetadata(ACCESS_KEY, { kind: 'session', operator: true } satisfies AccessRule);
/** Session + ADMIN of a workspace that has the reseller capability. */
export const RequireReseller = () =>
  SetMetadata(ACCESS_KEY, { kind: 'session', role: 'ADMIN', reseller: true } satisfies AccessRule);

export interface RequestWithPrincipal {
  principal?: Principal;
}

/** The authenticated principal; the only trusted source of `workspaceId`. */
export const CurrentPrincipal = createParamDecorator((_data: unknown, ctx: ExecutionContext): Principal => {
  const principal = ctx.switchToHttp().getRequest<RequestWithPrincipal>().principal;
  if (!principal) throw new Error('CurrentPrincipal used on a route without authentication');
  return principal;
});

/** Narrowing helpers for handlers that accept only one principal kind. */
export function asSession(principal: Principal): SessionPrincipal {
  if (principal.kind !== 'session') throw new Error('session principal required');
  return principal;
}
export function asApiKey(principal: Principal): ApiKeyPrincipal {
  if (principal.kind !== 'api_key') throw new Error('api key principal required');
  return principal;
}
