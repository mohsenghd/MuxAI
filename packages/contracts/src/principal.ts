import { z } from 'zod';

export const workspaceRoleSchema = z.enum(['ADMIN', 'MEMBER']);
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;

export const sessionPrincipalSchema = z.object({
  kind: z.literal('session'),
  userId: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  role: workspaceRoleSchema,
  isPlatformOperator: z.boolean(),
  workspaceIsReseller: z.boolean(),
});

export const apiKeyPrincipalSchema = z.object({
  kind: z.literal('api_key'),
  apiKeyId: z.string(),
  workspaceId: z.string(),
  ownerUserId: z.string().nullable(),
});

export const principalSchema = z.discriminatedUnion('kind', [
  sessionPrincipalSchema,
  apiKeyPrincipalSchema,
]);

/**
 * The only trusted source of `workspaceId`. Resolved once per request by the global guard
 * (identity domain) and passed explicitly to services. Never build one from request input.
 */
export type SessionPrincipal = z.infer<typeof sessionPrincipalSchema>;
export type ApiKeyPrincipal = z.infer<typeof apiKeyPrincipalSchema>;
export type Principal = z.infer<typeof principalSchema>;

/** Stable identifier of who is spending, for budgets, limits and usage attribution. */
export function principalActor(p: Principal): { userId: string | null; apiKeyId: string | null } {
  return p.kind === 'session'
    ? { userId: p.userId, apiKeyId: null }
    : { userId: p.ownerUserId, apiKeyId: p.apiKeyId };
}
