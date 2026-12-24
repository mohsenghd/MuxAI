// HTTP DTOs of the identity domain. File owner: ORION (extend freely; ASTRA reviews).
// Everything needs a session unless marked (public). Lists marked "page" take ?cursor&limit and
// return { data, nextCursor }; other responses are { data }. {ok} means { ok: true }.
//
// Authentication and own account
//   POST   /api/auth/login (public)                    loginRequestSchema -> MeResponse (sets cookie)
//   POST   /api/auth/logout                            -> {ok}
//   POST   /api/auth/password-reset/request (public)   passwordResetRequestSchema -> PasswordResetRequested
//   POST   /api/auth/password-reset/confirm (public)   passwordResetConfirmSchema -> {ok}
//   GET    /api/me                                     -> MeResponse
//   PATCH  /api/me                                     updateProfileRequestSchema -> MeResponse
//   POST   /api/me/active-workspace                    switchWorkspaceRequestSchema -> MeResponse
//   POST   /api/me/password                            changePasswordRequestSchema -> {ok} (ends other sessions)
//   GET    /api/me/sessions                            -> SessionDto[] (live sessions only)
//   POST   /api/me/sessions/:id/revoke                 -> {ok}
//   POST   /api/me/sessions/revoke-others              -> { revoked: number }
//   GET    /api/me/second-factor                       -> SecondFactorDto
//   POST   /api/me/second-factor/enrolment             beginSecondFactorSchema -> SecondFactorEnrolmentDto
//          Shows the secret once (QR code of `otpauthUrl` plus the text). Nothing changes until it is
//          confirmed; starting again replaces it. 409 SECOND_FACTOR_ENABLED
//   POST   /api/me/second-factor/confirm               secondFactorCodeRequestSchema -> RecoveryCodesDto
//          Turns it on, ends the other sessions. 409 SECOND_FACTOR_NOT_STARTED (none, or over 30 min old)
//   POST   /api/me/second-factor/verify                secondFactorCodeRequestSchema -> SecondFactorDto
//          Proves the factor again for this session, see SECOND FACTOR below.
//   POST   /api/me/second-factor/recovery-codes        secondFactorCodeRequestSchema -> RecoveryCodesDto
//          Replaces all recovery codes.
//   POST   /api/me/second-factor/disable               disableSecondFactorSchema -> SecondFactorDto
//          409 SECOND_FACTOR_MANDATORY: a platform operator where operators must have one (see below)
//   POST   /api/me/delete                              deleteAccountRequestSchema -> {ok} (clears cookie)
//          Irreversible. 409 LAST_ADMIN (details.workspaces: names) or LAST_OPERATOR.
//   POST   /api/me/invitations/accept                  invitationTokenSchema -> MeResponse (workspace activated)
//
// Invitation links (public): `<web>/<locale>/invite#token=<token>`; reset links:
// `<web>/<locale>/reset-password#token=<token>`. The token is in the fragment so that it never
// reaches a server log; the page reads it and POSTs it.
//   POST   /api/public/invitations/preview             invitationTokenSchema -> InvitationPreview
//   POST   /api/public/invitations/accept              acceptInvitationRequestSchema -> MeResponse (sets cookie)
//          New accounts only. 409 ACCOUNT_EXISTS: sign in, then POST /api/me/invitations/accept.
//   POST   /api/public/access-requests                 createAccessRequestSchema -> {ok}
//
// Current workspace (ADMIN unless noted)
//   GET    /api/workspaces/current (any member)        -> WorkspaceDto
//   PATCH  /api/workspaces/current                     updateWorkspaceRequestSchema -> WorkspaceDto
//   GET    /api/workspaces/current/members             -> MemberDto[]
//   PATCH  /api/workspaces/current/members/:userId     updateMemberRequestSchema -> MemberDto
//   POST   /api/workspaces/current/members/:userId/suspend | reactivate -> MemberDto
//   DELETE /api/workspaces/current/members/:userId     -> {ok} (also revokes the API keys they own)
//   GET    /api/workspaces/current/invitations         page of InvitationDto
//   POST   /api/workspaces/current/invitations         createInvitationRequestSchema -> CreatedInvitation
//   POST   /api/workspaces/current/invitations/:id/resend -> CreatedInvitation (the old link stops working)
//   POST   /api/workspaces/current/invitations/:id/revoke -> InvitationDto
//   GET    /api/workspaces/current/api-keys            -> ApiKeyDto[]
//   POST   /api/workspaces/current/api-keys            createApiKeyRequestSchema -> CreatedApiKeyDto
//   PATCH  /api/workspaces/current/api-keys/:id        updateApiKeyRequestSchema -> ApiKeyDto
//   POST   /api/workspaces/current/api-keys/:id/rotate -> CreatedApiKeyDto (same key record, new secret)
//   POST   /api/workspaces/current/api-keys/:id/revoke -> ApiKeyDto
//   GET    /api/workspaces/current/deletion            -> WorkspaceDeletionDto | null (open request)
//   POST   /api/workspaces/current/deletion            requestWorkspaceDeletionSchema -> WorkspaceDeletionDto
//          Nothing is deleted until an operator confirms; the workspace keeps working.
//   DELETE /api/workspaces/current/deletion            -> {ok} (withdraws the request)
//   GET    /api/workspaces/current/audit               auditQuerySchema, page of AuditEntryDto
//
// Notifications of the signed-in user in the active workspace. An operator also gets their platform
// notifications (billing.exchange_rate_expiring, billing.exchange_rate_expired; params: expiresAt,
// absent when the rate was never dated; provider.low_balance, provider.unhealthy, provider.recovered; params: providerName;
// supply.expiring: accountName, daysLeft, expiresAt; supply.expired: accountName, expiredAt;
// supply.margin_breach, supply.margin_warning: accountName, modelId;
// supply.rates_republished, supply.stated_rate_kept, supply.no_rate_after_term: accountName;
// supply.usage_difference: accountName, adopted (boolean); supply.balance_low: accountName, currency),
// with or without an active workspace. Everybody else without one: 403 NO_ACTIVE_WORKSPACE.
//   GET    /api/notifications?unread=true              page of NotificationDto
//   GET    /api/notifications/unread-count             -> { count: number }
//   POST   /api/notifications/:id/read                 -> NotificationDto
//   POST   /api/notifications/read-all                 -> { updated: number }
//
// Reseller (ADMIN of a reseller workspace). Balances come from the billing domain.
//   GET    /api/reseller/customers                     -> ResellerCustomerDto[]
//   POST   /api/reseller/customers                     createCustomerRequestSchema -> CreatedCustomer
//   POST   /api/reseller/customers/:id/admin-invitation adminInvitationRequestSchema -> CreatedInvitation
//          Replaces a lost first-admin link; 409 CUSTOMER_ALREADY_ONBOARDED once somebody joined.
//
// Operator
//   GET    /api/admin/workspaces                       adminWorkspacesQuerySchema, page of AdminWorkspaceDto
//   POST   /api/admin/workspaces                       adminCreateWorkspaceRequestSchema -> AdminCreatedWorkspace
//   GET    /api/admin/workspaces/:id                   -> AdminWorkspaceDetailDto
//   POST   /api/admin/workspaces/:id/suspend | reactivate -> AdminWorkspaceDto
//   POST   /api/admin/workspaces/:id/reseller          toggleRequestSchema -> AdminWorkspaceDto
//   POST   /api/admin/workspaces/:id/link-reseller     linkResellerRequestSchema -> AdminWorkspaceDto
//   POST   /api/admin/workspaces/:id/unlink-reseller   -> AdminWorkspaceDto
//   POST   /api/admin/workspaces/:id/admin-invitation  adminInvitationRequestSchema -> CreatedInvitation
//   GET    /api/admin/deletion-requests                deletionRequestsQuerySchema, page of WorkspaceDeletionDto
//   POST   /api/admin/workspaces/:id/delete            confirmWorkspaceDeletionSchema -> WorkspaceDeletionDto
//          Irreversible. Needs an open request, and `acknowledgeCredit` when credit is left.
//          Billing and audit records are kept.
//   GET    /api/admin/users                            adminUsersQuerySchema, page of AdminUserDto
//   POST   /api/admin/users/:id/operator               toggleRequestSchema -> AdminUserDto
//   POST   /api/admin/users/:id/delete                 confirmUserDeletionSchema -> {ok} (irreversible)
//   POST   /api/admin/users/:id/password-reset         -> CreatedPasswordReset
//   POST   /api/admin/users/:id/second-factor/reset    -> AdminUserDto. Removes another user's factor and
//          ends their sessions. 409 SECOND_FACTOR_OWN (use disable), SECOND_FACTOR_NOT_ENABLED
//   GET    /api/admin/activity                         activityQuerySchema -> PlatformActivityDto
//   GET    /api/admin/audit                            adminAuditQuerySchema, page of AuditEntryDto
//   GET    /api/admin/access-requests                  accessRequestsQuerySchema, page of AccessRequestDto
//   POST   /api/admin/access-requests/:id/handle       -> AccessRequestDto
//
// Files. Other domains return a short-lived `url` of this endpoint; open
// it in the browser that is signed in. It works only for the user it was created for.
//   GET    /api/downloads?token=...                    -> file. 404 not yours or gone; 410 LINK_EXPIRED
//
// Development mailbox (MUXAI_MODE=demo only; 404 in live)
//   GET    /api/dev/mailbox                            page of DevMailDto. An operator sees every
//          message; a workspace ADMIN only those they triggered in the active workspace.
//
// MAIL. With MAIL_DRIVER=none (default) nothing is sent: `inviteUrl` and `resetUrl` hold the link and
// the person who gets it passes it on; the UI must not say "email sent". With MAIL_DRIVER=smtp both
// are null, the link goes to the recipient only, and `mail` tells how the delivery went.
//
// SECOND FACTOR (TOTP, off by default, per user). When it is on:
//   - Login without `code` and with the right password answers 401 SECOND_FACTOR_REQUIRED: ask for the
//     code and send email, password and code again. A wrong or already used code: 401
//     SECOND_FACTOR_INVALID. `code` is six digits from the app or a recovery code.
//   - Sensitive operator actions (approve a supply agreement, store or link a supply credential, enable
//     routing also in bulk, put a pool back into service or open it to workspaces, add an account to a
//     pool also in bulk, dedicate an account to a workspace or end that, classify a workspace for supply, record a term or a renewal, import
//     accounts except as a dry run, approve a payment, grant operator rights, issue a password reset, reset a
//     second factor, link a workspace to a reseller, reactivate a workspace) and everything that gives somebody admin rights over
//     a workspace (operator and reseller: every admin-invitation; workspace admin: an invitation or a
//     role change to ADMIN, resending any invitation, reactivating any member), and
//     for a workspace admin creating or rotating an API key or changing anything but its name, need a proof not older than 15 minutes in this session; signing in counts. Without
//     it: 403 SECOND_FACTOR_STEP_UP. Ask for a code, POST /api/me/second-factor/verify, repeat the action.
//   - OPERATOR_SECOND_FACTOR=required (the default in live mode; optional in demo mode): a platform
//     operator without a second factor gets 403 SECOND_FACTOR_ENROLMENT_REQUIRED on every action that
//     would ask for a proof, also as the admin of a workspace. Send them to the enrolment, then repeat
//     the action. Signing in, the enrolment and everything that needs no proof still work. An operator
//     cannot turn the own factor off: 409 SECOND_FACTOR_MANDATORY. Another operator can still reset
//     it; the next such action then needs a new enrolment. Other users are not affected.
//   - A code works once. Right after signing in, the user has to wait for the next one (up to 30 s).
//   - Signed in, a wrong code is 403 SECOND_FACTOR_INVALID (not 401: the session is fine).
//
// Error codes
//   400 VALIDATION_ERROR, EXPIRY_IN_PAST, OWNER_NOT_A_MEMBER,
//       INVALID_INVITATION, INVALID_RESET_TOKEN (both: unknown, expired, used or revoked),
//       CONFIRMATION_MISMATCH, JSON_TOO_DEEP
//   401 UNAUTHENTICATED, INVALID_CREDENTIALS, SECOND_FACTOR_REQUIRED, SECOND_FACTOR_INVALID (login)
//   403 FORBIDDEN, ACCOUNT_SUSPENDED, CSRF_INVALID, ORIGIN_NOT_ALLOWED, NO_ACTIVE_WORKSPACE,
//       WRONG_PASSWORD (current password), INVITATION_EMAIL_MISMATCH, SECOND_FACTOR_INVALID,
//       SECOND_FACTOR_STEP_UP, SECOND_FACTOR_ENROLMENT_REQUIRED
//   404 NOT_FOUND
//   409 ALREADY_MEMBER, INVITATION_OPEN, INVITATION_CLOSED, ACCOUNT_EXISTS, LAST_ADMIN,
//       LAST_OPERATOR, API_KEY_NOT_ACTIVE, CUSTOMER_ALREADY_ONBOARDED, NOT_A_RESELLER,
//       RESELLER_NESTING, RESELLER_HAS_CUSTOMERS, ALREADY_LINKED, USER_NOT_ACTIVE,
//       DELETION_NOT_REQUESTED, CREDIT_REMAINING, CREDIT_CHANGED,
//       WORKSPACE_DELETED, CONCURRENT_CHANGE (try again), SECOND_FACTOR_ENABLED,
//       SECOND_FACTOR_NOT_ENABLED, SECOND_FACTOR_NOT_STARTED, SECOND_FACTOR_OWN,
//       SECOND_FACTOR_MANDATORY
//   410 LINK_EXPIRED (download link)
//   429 TOO_MANY_ATTEMPTS (details.retryAfterSeconds)
//   503 SERVICE_UNAVAILABLE
// `status: SUSPENDED` in a membership of MeResponse also covers a suspended workspace: it cannot
// be activated.
import { z } from 'zod';
import { isoDateTime, localeSchema, modeSchema, pageQuerySchema } from './common.ts';
import { workspaceRoleSchema } from '../principal.ts';
import { nonNegativeMoneyStringSchema, usdAmountInputSchema } from '../money.ts';

/** Six digits from the authenticator app, or a recovery code. */
export const secondFactorCodeSchema = z.string().trim().min(6).max(40);

export const loginRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(256),
  /** Only after 401 SECOND_FACTOR_REQUIRED. */
  code: secondFactorCodeSchema.optional(),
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
  /** Member the key spends for; null = workspace service key. */
  ownerUserId: z.string().nullable(),
  expiresAt: isoDateTime.nullable(),
  lastUsedAt: isoDateTime.nullable(),
  revokedAt: isoDateTime.nullable(),
  /** When the secret was last replaced; null = never rotated. */
  rotatedAt: isoDateTime.nullable(),
  /** Hard spending cap for this key; null = none. Enforced by billing budgets. */
  spendingLimit: nonNegativeMoneyStringSchema.nullable(),
  /** null = all models permitted. */
  allowedModels: z.array(z.string()).nullable(),
});
export type ApiKeyDto = z.infer<typeof apiKeyDtoSchema>;

export const createApiKeyRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  expiresAt: isoDateTime.nullable().optional(),
  /** Hard cap; null = none. */
  spendingLimit: usdAmountInputSchema.nullable().optional(),
  allowedModels: z.array(z.string().min(1).max(200)).max(200).nullable().optional(),
  /** Attribute usage and member limits to this active member. Default: workspace service key. */
  ownerUserId: z.string().min(1).nullable().optional(),
});
export type CreateApiKeyRequest = z.infer<typeof createApiKeyRequestSchema>;

export const createdApiKeyDtoSchema = z.object({
  apiKey: apiKeyDtoSchema,
  /** Full secret `mux_<keyId>_<secret>`. Returned exactly once. */
  secret: z.string(),
});
export type CreatedApiKeyDto = z.infer<typeof createdApiKeyDtoSchema>;

/** Omitted fields stay as they are; null clears a restriction. Revoked keys cannot be edited. */
export const updateApiKeyRequestSchema = createApiKeyRequestSchema.partial();
export type UpdateApiKeyRequest = z.infer<typeof updateApiKeyRequestSchema>;

// ---------- Shared pieces ----------
export const emailSchema = z.string().trim().toLowerCase().email().max(254);
const personNameSchema = z.string().trim().min(1).max(100);
const workspaceNameSchema = z.string().trim().min(1).max(120);
const oneTimeTokenSchema = z.string().min(1).max(200);
/** null = all models; [] = none. */
const allowedModelsSchema = z.array(z.string().min(1).max(200)).max(200).nullable();
export const PASSWORD_MIN_LENGTH = 10;
export const newPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(256);
export const memberStatusSchema = z.enum(['ACTIVE', 'SUSPENDED']);
/** Turns a capability on or off. */
export const toggleRequestSchema = z.object({ enabled: z.boolean() });
export type ToggleRequest = z.infer<typeof toggleRequestSchema>;

// ---------- Own account ----------
export const updateProfileRequestSchema = z.object({
  name: personNameSchema.optional(),
  locale: localeSchema.optional(),
});
export type UpdateProfileRequest = z.infer<typeof updateProfileRequestSchema>;

export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: newPasswordSchema,
});
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const passwordResetRequestSchema = z.object({ email: emailSchema });
export type PasswordResetRequest = z.infer<typeof passwordResetRequestSchema>;
/** Identical whether or not the account exists. */
export const passwordResetRequestedSchema = z.object({
  ok: z.literal(true),
  /**
   * Where a link would appear; depends on the server mode only. `dev_mailbox` (demo): an operator
   * can open it there. `mail`: if the account exists, a link is on its way to the address. `none`:
   * nothing is delivered; ask an operator for a reset link.
   */
  delivery: z.enum(['dev_mailbox', 'mail', 'none']),
});
export type PasswordResetRequested = z.infer<typeof passwordResetRequestedSchema>;

/** Ends every session of the user. */
export const passwordResetConfirmSchema = z.object({ token: oneTimeTokenSchema, password: newPasswordSchema });
export type PasswordResetConfirm = z.infer<typeof passwordResetConfirmSchema>;

export const sessionDtoSchema = z.object({
  id: z.string(),
  /** The session making this request. */
  current: z.boolean(),
  createdAt: isoDateTime,
  lastSeenAt: isoDateTime,
  expiresAt: isoDateTime,
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
});
export type SessionDto = z.infer<typeof sessionDtoSchema>;

export const secondFactorDtoSchema = z.object({
  enabled: z.boolean(),
  enabledAt: isoDateTime.nullable(),
  recoveryCodesLeft: z.number().int(),
  /** Sensitive actions work until then without another code; null = a code is needed first. */
  provenUntil: isoDateTime.nullable(),
});
export type SecondFactorDto = z.infer<typeof secondFactorDtoSchema>;
/** The password: a stolen session must not be able to lock its owner out. */
export const beginSecondFactorSchema = z.object({ password: z.string().min(1).max(256) });
export type BeginSecondFactor = z.infer<typeof beginSecondFactorSchema>;
export const secondFactorEnrolmentDtoSchema = z.object({
  /** Base32, for typing it in. Returned once; never store or log it. */
  secret: z.string(),
  /** Content of the QR code. Draw it in the browser; never send it to a service. */
  otpauthUrl: z.string(),
  expiresAt: isoDateTime,
});
export type SecondFactorEnrolmentDto = z.infer<typeof secondFactorEnrolmentDtoSchema>;
export const secondFactorCodeRequestSchema = z.object({ code: secondFactorCodeSchema });
export type SecondFactorCodeRequest = z.infer<typeof secondFactorCodeRequestSchema>;
export const disableSecondFactorSchema = z.object({
  password: z.string().min(1).max(256),
  code: secondFactorCodeSchema,
});
export type DisableSecondFactor = z.infer<typeof disableSecondFactorSchema>;
/** Returned exactly once: the user has to save them. Each works once. */
export const recoveryCodesDtoSchema = z.object({ recoveryCodes: z.array(z.string()) });
export type RecoveryCodesDto = z.infer<typeof recoveryCodesDtoSchema>;

// ---------- Workspace and members ----------
export const workspaceDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  isReseller: z.boolean(),
  /** Name of the reseller this workspace buys through, if any. */
  resellerName: z.string().nullable(),
  allowedModels: allowedModelsSchema,
  createdAt: isoDateTime,
});
export type WorkspaceDto = z.infer<typeof workspaceDtoSchema>;

export const updateWorkspaceRequestSchema = z.object({
  name: workspaceNameSchema.optional(),
  allowedModels: allowedModelsSchema.optional(),
});
export type UpdateWorkspaceRequest = z.infer<typeof updateWorkspaceRequestSchema>;

export const memberDtoSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: workspaceRoleSchema,
  status: memberStatusSchema,
  allowedModels: allowedModelsSchema,
  joinedAt: isoDateTime,
});
export type MemberDto = z.infer<typeof memberDtoSchema>;

export const updateMemberRequestSchema = z.object({
  role: workspaceRoleSchema.optional(),
  allowedModels: allowedModelsSchema.optional(),
});
export type UpdateMemberRequest = z.infer<typeof updateMemberRequestSchema>;

// ---------- Invitations ----------
/** Delivery of the latest mailed link. */
export const mailDeliverySchema = z.object({
  /** SENT: the mail server accepted the message; whether it reached the inbox is not known. */
  status: z.enum(['QUEUED', 'SENT', 'FAILED']),
  /**
   * Only with FAILED. RECIPIENT_REJECTED: check the address. SERVER_UNAVAILABLE: every attempt
   * failed. NOT_PROCESSED: no result after an hour; it may still arrive later.
   */
  reason: z.enum(['RECIPIENT_REJECTED', 'SERVER_UNAVAILABLE', 'NOT_PROCESSED']).nullable(),
  /** Time of the result, or of the request while there is none. */
  at: isoDateTime,
});
export type MailDelivery = z.infer<typeof mailDeliverySchema>;

export const invitationDtoSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: workspaceRoleSchema,
  status: z.enum(['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED']),
  createdAt: isoDateTime,
  expiresAt: isoDateTime,
  invitedByName: z.string().nullable(),
  /** null: the link was handed over, not mailed. After FAILED, resend or correct the address. */
  mail: mailDeliverySchema.nullable().default(null),
});
export type InvitationDto = z.infer<typeof invitationDtoSchema>;

export const createInvitationRequestSchema = z.object({
  email: emailSchema,
  role: workspaceRoleSchema.default('MEMBER'),
});
export type CreateInvitationRequest = z.infer<typeof createInvitationRequestSchema>;

export const createdInvitationSchema = z.object({
  invitation: invitationDtoSchema,
  /**
   * The single-use link, returned exactly once: show it with a copy button and say that the admin
   * has to pass it on. If it is lost, resend to get a new one. null: it is sent by mail instead
   * and nobody but the recipient sees it.
   */
  inviteUrl: z.string().nullable(),
});
export type CreatedInvitation = z.infer<typeof createdInvitationSchema>;

export const invitationTokenSchema = z.object({ token: oneTimeTokenSchema });
export type InvitationToken = z.infer<typeof invitationTokenSchema>;

export const invitationPreviewSchema = z.object({
  workspaceName: z.string(),
  email: z.string(),
  role: workspaceRoleSchema,
  expiresAt: isoDateTime,
  /** true: sign in with this email first; false: show the name and password form. */
  accountExists: z.boolean(),
});
export type InvitationPreview = z.infer<typeof invitationPreviewSchema>;

export const acceptInvitationRequestSchema = z.object({
  token: oneTimeTokenSchema,
  name: personNameSchema,
  password: newPasswordSchema,
  locale: localeSchema.optional(),
});
export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequestSchema>;

// ---------- Audit log ----------
export const auditQuerySchema = pageQuerySchema.extend({
  /** Exact action ("apikey.revoked") or a prefix ending with a dot ("apikey."). */
  action: z.string().min(1).max(100).optional(),
  actorId: z.string().min(1).max(100).optional(),
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
});
export type AuditQuery = z.infer<typeof auditQuerySchema>;
export const adminAuditQuerySchema = auditQuerySchema.extend({
  workspaceId: z.string().min(1).max(100).optional(),
});
export type AdminAuditQuery = z.infer<typeof adminAuditQuerySchema>;

export const auditEntryDtoSchema = z.object({
  id: z.string(),
  occurredAt: isoDateTime,
  workspaceId: z.string().nullable(),
  /**
   * Workspace view: people outside the workspace (platform staff, reseller) are PLATFORM without
   * ID or name, and `ip` is null for them.
   */
  actor: z.object({
    type: z.enum(['USER', 'API_KEY', 'SYSTEM', 'PLATFORM']),
    id: z.string().nullable(),
    name: z.string().nullable(),
  }),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable(),
  /** Workspace view: null for actions of other domains, which may carry internal figures. */
  metadata: z.record(z.string(), z.unknown()).nullable(),
  ip: z.string().nullable(),
});
export type AuditEntryDto = z.infer<typeof auditEntryDtoSchema>;

// ---------- Notifications ----------
export const notificationsQuerySchema = pageQuerySchema.extend({
  unread: z.enum(['true', 'false']).optional(),
});
export type NotificationsQuery = z.infer<typeof notificationsQuerySchema>;

export const notificationDtoSchema = z.object({
  id: z.string(),
  /** Message key, e.g. "wallet.low_balance"; `params` fill the localized text. */
  kind: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  createdAt: isoDateTime,
  readAt: isoDateTime.nullable(),
});
export type NotificationDto = z.infer<typeof notificationDtoSchema>;

// ---------- Reseller ----------
export const resellerCustomerDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: memberStatusSchema,
  createdAt: isoDateTime,
  /** Mail of the first-admin invitation, while nobody has joined the customer. */
  adminMail: mailDeliverySchema.nullable().default(null),
});
export type ResellerCustomerDto = z.infer<typeof resellerCustomerDtoSchema>;

export const createCustomerRequestSchema = z.object({ name: workspaceNameSchema, adminEmail: emailSchema });
export type CreateCustomerRequest = z.infer<typeof createCustomerRequestSchema>;

export const createdCustomerSchema = z.object({
  customer: resellerCustomerDtoSchema,
  adminInvitation: createdInvitationSchema,
});
export type CreatedCustomer = z.infer<typeof createdCustomerSchema>;

export const adminInvitationRequestSchema = z.object({ email: emailSchema });
export type AdminInvitationRequest = z.infer<typeof adminInvitationRequestSchema>;

// ---------- Operator: workspaces and users ----------
export const adminWorkspacesQuerySchema = pageQuerySchema.extend({
  /** Part of the name, or the exact ID. */
  search: z.string().trim().min(1).max(120).optional(),
  status: memberStatusSchema.optional(),
  reseller: z.enum(['true', 'false']).optional(),
});
export type AdminWorkspacesQuery = z.infer<typeof adminWorkspacesQuerySchema>;

export const adminWorkspaceDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(['ORGANIZATION', 'PERSONAL']),
  status: memberStatusSchema,
  isReseller: z.boolean(),
  /** Parent reseller, if this is a reseller's customer. */
  reseller: z.object({ id: z.string(), name: z.string() }).nullable(),
  memberCount: z.number().int(),
  createdAt: isoDateTime,
});
export type AdminWorkspaceDto = z.infer<typeof adminWorkspaceDtoSchema>;

export const adminWorkspaceDetailDtoSchema = adminWorkspaceDtoSchema.extend({
  members: z.array(memberDtoSchema),
  customers: z.array(resellerCustomerDtoSchema),
  openInvitations: z.array(invitationDtoSchema),
});
export type AdminWorkspaceDetailDto = z.infer<typeof adminWorkspaceDetailDtoSchema>;

export const adminCreateWorkspaceRequestSchema = z
  .object({
    name: workspaceNameSchema,
    adminEmail: emailSchema,
    isReseller: z.boolean().default(false),
    resellerWorkspaceId: z.string().min(1).nullable().default(null),
  })
  .refine((v) => !(v.isReseller && v.resellerWorkspaceId), {
    message: 'a customer of a reseller cannot be a reseller',
    path: ['resellerWorkspaceId'],
  });
export type AdminCreateWorkspaceRequest = z.infer<typeof adminCreateWorkspaceRequestSchema>;

export const adminCreatedWorkspaceSchema = z.object({
  workspace: adminWorkspaceDtoSchema,
  adminInvitation: createdInvitationSchema,
});
export type AdminCreatedWorkspace = z.infer<typeof adminCreatedWorkspaceSchema>;

export const linkResellerRequestSchema = z.object({ resellerWorkspaceId: z.string().min(1) });
export type LinkResellerRequest = z.infer<typeof linkResellerRequestSchema>;

export const adminUsersQuerySchema = pageQuerySchema.extend({
  /** Part of the email or name, or the exact ID. */
  search: z.string().trim().min(1).max(254).optional(),
  operator: z.enum(['true', 'false']).optional(),
});
export type AdminUsersQuery = z.infer<typeof adminUsersQuerySchema>;

export const adminUserDtoSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  status: memberStatusSchema,
  isPlatformOperator: z.boolean(),
  secondFactorEnabled: z.boolean().default(false),
  createdAt: isoDateTime,
  memberships: z.array(
    z.object({
      workspaceId: z.string(),
      workspaceName: z.string(),
      role: workspaceRoleSchema,
      status: memberStatusSchema,
    }),
  ),
  /** Latest reset link an operator had mailed in the last 7 days. */
  resetMail: mailDeliverySchema.nullable().default(null),
});
export type AdminUserDto = z.infer<typeof adminUserDtoSchema>;

/**
 * Single-use link, returned exactly once and valid for one hour. The operator passes it on.
 * null: it is mailed to the account's address instead; see `AdminUserDto.resetMail`.
 */
export const createdPasswordResetSchema = z.object({ resetUrl: z.string().nullable(), expiresAt: isoDateTime });
export type CreatedPasswordReset = z.infer<typeof createdPasswordResetSchema>;

// ---------- Data deletion ----------
/** Self-service account deletion. */
export const deleteAccountRequestSchema = z.object({ password: z.string().min(1).max(256) });
export type DeleteAccountRequest = z.infer<typeof deleteAccountRequestSchema>;

/** The exact workspace name, typed by the person. */
export const requestWorkspaceDeletionSchema = z.object({ confirmName: z.string().max(200) });
export type RequestWorkspaceDeletion = z.infer<typeof requestWorkspaceDeletionSchema>;
/** Credit in a workspace wallet, USD. */
const walletCreditSchema = z.object({
  available: nonNegativeMoneyStringSchema,
  reserved: nonNegativeMoneyStringSchema,
});
/**
 * `acknowledgeCredit: true` is the operator's explicit decision to delete a workspace that still has
 * credit. Without it such a deletion answers 409 CREDIT_REMAINING with details {available, reserved}.
 * `expectedCredit`: the amounts the operator was shown (`credit` of the request). When they changed
 * since, the answer is 409 CREDIT_CHANGED with the current amounts and nothing is deleted.
 */
export const confirmWorkspaceDeletionSchema = requestWorkspaceDeletionSchema.extend({
  acknowledgeCredit: z.boolean().default(false),
  expectedCredit: walletCreditSchema.optional(),
});
export type ConfirmWorkspaceDeletion = z.infer<typeof confirmWorkspaceDeletionSchema>;
/** The exact email of the user, typed by the operator. */
export const confirmUserDeletionSchema = z.object({ confirmEmail: emailSchema });
export type ConfirmUserDeletion = z.infer<typeof confirmUserDeletionSchema>;

export const workspaceDeletionDtoSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  status: z.enum(['REQUESTED', 'CANCELLED', 'COMPLETED']),
  requestedByName: z.string().nullable(),
  requestedAt: isoDateTime,
  /** When it was withdrawn or carried out. */
  closedAt: isoDateTime.nullable(),
  /** Credit in the wallet right now, USD. Null unless the request is open. */
  credit: walletCreditSchema.nullable(),
});
export type WorkspaceDeletionDto = z.infer<typeof workspaceDeletionDtoSchema>;

export const deletionRequestsQuerySchema = pageQuerySchema.extend({
  status: z.enum(['REQUESTED', 'CANCELLED', 'COMPLETED']).optional(),
});
export type DeletionRequestsQuery = z.infer<typeof deletionRequestsQuerySchema>;

// ---------- Activity ----------
/** Default: the last 30 days. */
export const activityQuerySchema = z
  .object({ from: isoDateTime.optional(), to: isoDateTime.optional() })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) < Date.parse(q.to), {
    path: ['from'],
    message: 'must be before `to`',
  });
export type ActivityQuery = z.infer<typeof activityQuerySchema>;

/**
 * Active = made at least one accepted request in [from, to): a signed-in request counts for the
 * user and the active workspace, an API key request for its workspace and the key's owner, if any.
 * Resolution: half an hour.
 */
export const platformActivityDtoSchema = z.object({
  from: isoDateTime,
  to: isoDateTime,
  activeWorkspaces: z.number().int().nonnegative(),
  activeUsers: z.number().int().nonnegative(),
  /** Oldest record; an earlier part of the range is unknown, not inactive. Null: nothing recorded. */
  recordedSince: isoDateTime.nullable(),
});
export type PlatformActivityDto = z.infer<typeof platformActivityDtoSchema>;

// ---------- Access requests ----------
/** "Request access" form of the landing page. Creates no account. */
export const createAccessRequestSchema = z.object({
  company: z.string().trim().min(1).max(200),
  name: personNameSchema,
  email: emailSchema,
  message: z.string().trim().max(2000).default(''),
});
export type CreateAccessRequest = z.infer<typeof createAccessRequestSchema>;

export const accessRequestsQuerySchema = pageQuerySchema.extend({
  status: z.enum(['NEW', 'HANDLED']).optional(),
});
export type AccessRequestsQuery = z.infer<typeof accessRequestsQuerySchema>;

export const accessRequestDtoSchema = z.object({
  id: z.string(),
  company: z.string(),
  name: z.string(),
  email: z.string(),
  message: z.string(),
  status: z.enum(['NEW', 'HANDLED']),
  createdAt: isoDateTime,
  handledAt: isoDateTime.nullable(),
});
export type AccessRequestDto = z.infer<typeof accessRequestDtoSchema>;

// ---------- Development mailbox (demo mode) ----------
export const devMailDtoSchema = z.object({
  id: z.string(),
  kind: z.enum(['INVITATION', 'PASSWORD_RESET']),
  /** Address the message would have gone to. */
  to: z.string(),
  link: z.string(),
  createdAt: isoDateTime,
});
export type DevMailDto = z.infer<typeof devMailDtoSchema>;
