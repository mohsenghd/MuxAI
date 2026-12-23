// HTTP DTOs of the identity domain. File owner: ORION (extend freely; ASTRA reviews).
// Wave 1 surface (normative so the web app can be built in parallel):
//   POST /api/auth/login            loginRequestSchema  -> { data: MeResponse }  (sets cookie)
//   POST /api/auth/logout           -> { data: { ok: true } }
//   GET  /api/me                    -> { data: MeResponse }
//   POST /api/me/active-workspace   switchWorkspaceRequestSchema -> { data: MeResponse }
//   GET  /api/workspaces/current/api-keys            -> { data: ApiKeyDto[] }
//   POST /api/workspaces/current/api-keys            createApiKeyRequestSchema -> { data: CreatedApiKeyDto }
//   POST /api/workspaces/current/api-keys/:id/revoke -> { data: ApiKeyDto }
import { z } from 'zod';
import { isoDateTime, localeSchema, modeSchema } from './common.ts';
import { workspaceRoleSchema } from '../principal.ts';
import { nonNegativeMoneyStringSchema } from '../money.ts';

export const loginRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(256),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const membershipDtoSchema = z.object({
  workspaceId: z.string(),
  workspaceName: z.string(),
  role: workspaceRoleSchema,
  isReseller: z.boolean(),
  status: z.enum(['ACTIVE', 'SUSPENDED']),
});
export type MembershipDto = z.infer<typeof membershipDtoSchema>;

export const meResponseSchema = z.object({
  user: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    locale: localeSchema,
    isPlatformOperator: z.boolean(),
  }),
  memberships: z.array(membershipDtoSchema),
  activeWorkspaceId: z.string().nullable(),
  csrfToken: z.string(),
  mode: modeSchema,
});
export type MeResponse = z.infer<typeof meResponseSchema>;

export const switchWorkspaceRequestSchema = z.object({ workspaceId: z.string().min(1) });

export const apiKeyDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Display prefix such as "mux_ab12cd…"; never the secret. */
  prefix: z.string(),
  status: z.enum(['ACTIVE', 'REVOKED', 'EXPIRED']),
  createdAt: isoDateTime,
  createdByUserId: z.string().nullable(),
  expiresAt: isoDateTime.nullable(),
  lastUsedAt: isoDateTime.nullable(),
  revokedAt: isoDateTime.nullable(),
  /** Hard spending cap for this key; null = none. Enforced by billing budgets. */
  spendingLimit: nonNegativeMoneyStringSchema.nullable(),
  /** null = all models permitted. */
  allowedModels: z.array(z.string()).nullable(),
});
export type ApiKeyDto = z.infer<typeof apiKeyDtoSchema>;

export const createApiKeyRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  expiresAt: isoDateTime.nullable().optional(),
  spendingLimit: nonNegativeMoneyStringSchema.nullable().optional(),
  allowedModels: z.array(z.string().min(1)).max(200).nullable().optional(),
});
export type CreateApiKeyRequest = z.infer<typeof createApiKeyRequestSchema>;

export const createdApiKeyDtoSchema = z.object({
  apiKey: apiKeyDtoSchema,
  /** Full secret `mux_<keyId>_<secret>`. Returned exactly once. */
  secret: z.string(),
});
export type CreatedApiKeyDto = z.infer<typeof createdApiKeyDtoSchema>;
