// HTTP DTOs of the Supply Orchestrator. Operator only: every route lives under
// `/api/admin/supply`, needs a session cookie and a platform operator, and none of these shapes
// ever appears in a customer-facing response, export or page.
//
// File layout: one marked section per owner. Edit only inside your own section.
//   ORION  inventory   suppliers, agreements, plans, accounts, terms, renewals, credentials, pools,
//                      quota groups, workspace profiles, import/export, bulk
//   VEGA   capacity    quota definitions, windows, snapshots, reconciliations, holds, usage
//   NOVA   routing     pool policies (versions, preview, activate), decisions, simulator,
//                      distribution, incidents, health
//   TERRA  economics   expenses, cost rates, account economics, summary, overview,
//                      procurement plan, margin breaches
//
// Rules for every section (agreed with the web owners):
// - Zod schemas for request bodies, queries and responses; types inferred from them.
// - Envelope `{ data }`, lists `{ data, nextCursor }` (see ./common.ts); named filters, search, sort.
// - Money: nUSD decimal strings (moneyStringSchema). Quota amounts: whole-number strings
//   (wholeAmountStringSchema). `null` means unknown, never zero.
// - Every usage or quota figure carries `usageSource` and `confidence`; an estimate is never
//   shaped like a confirmed value.
// - Enumerations come from ../supply.ts. Server text that the UI must translate is a stable
//   code plus parameters (failed agreement clause, transition refusal, incident code), not prose.
// - Entities that have actions carry `allowedActions` with a disabled reason code, so the web
//   app never re-implements a status machine.
// - Credentials are write-only. A read returns `{ kind, last4, updatedAt }` and nothing else.
// - Bulk and import results are per row: `{ row, ok, code?, field? }`; import supports `dryRun`.
import { z } from 'zod';
import { USAGE_CONFIDENCE, USAGE_SOURCES } from '../supply.ts';

export const SUPPLY_ADMIN_BASE = '/api/admin/supply';

// ---------- Shared by every section (ASTRA) ----------

export const usageSourceSchema = z.enum(USAGE_SOURCES);
export const usageConfidenceSchema = z.enum(USAGE_CONFIDENCE);

/** A translatable reason: stable code plus parameters. */
export const reasonCodeSchema = z.object({
  code: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type ReasonCode = z.infer<typeof reasonCodeSchema>;

/** One action the operator may or may not take on an entity right now. */
export const allowedActionSchema = z.object({
  action: z.string(),
  allowed: z.boolean(),
  /** Present when `allowed` is false. */
  disabledReason: reasonCodeSchema.optional(),
});
export type AllowedAction = z.infer<typeof allowedActionSchema>;

/** Result of one row of a bulk operation or an import. */
export const rowResultSchema = z.object({
  row: z.number().int().nonnegative(),
  ok: z.boolean(),
  id: z.string().optional(),
  code: z.string().optional(),
  field: z.string().optional(),
  /** The account that a refusal names, e.g. the one that has the reference already. */
  accountId: z.string().optional(),
});
export type RowResult = z.infer<typeof rowResultSchema>;

// ---------- ORION: inventory ----------
//
// Paths are relative to /api/admin/supply. Pages take ?cursor&limit. Request bodies are strict: an
// unknown field is refused, never ignored. An update sends only what changes; `null` clears.
//
//   GET    suppliers?search=                 page of SupplierDto
//   POST   suppliers                         createSupplierSchema -> SupplierDto
//   GET    suppliers/:id                     -> SupplierDto
//   PATCH  suppliers/:id                     updateSupplierSchema -> SupplierDto
//   GET    agreements?supplierId&status&search   page of SupplierAgreementDto
//   POST   agreements                        createAgreementSchema -> SupplierAgreementDto (DRAFT)
//   GET    agreements/:id                    -> SupplierAgreementDto
//   PATCH  agreements/:id                    updateAgreementSchema -> SupplierAgreementDto
//          Only in DRAFT, PENDING_VERIFICATION and SUSPENDED. Every edit raises `version`.
//   GET    agreements/:id/approvals          -> SupplierAgreementApprovalDto[] (newest first)
//   POST   agreements/:id/submit             -> SupplierAgreementDto
//   POST   agreements/:id/approve            approveAgreementSchema -> SupplierAgreementDto
//   POST   agreements/:id/suspend            supplyReasonSchema -> SupplierAgreementDto
//   POST   agreements/:id/terminate          supplyReasonSchema -> SupplierAgreementDto (final)
//   GET    plans?supplierId&includeArchived  page of SupplyPlanDto
//   POST   plans                             createSupplyPlanSchema -> SupplyPlanDto
//   PATCH  plans/:id                         updateSupplyPlanSchema -> SupplyPlanDto
//   GET    accounts                          supplyAccountQuerySchema; page of SupplyAccountDto
//   POST   accounts                          createSupplyAccountSchema -> SupplyAccountDto
//   GET    accounts/:id                      -> SupplyAccountDto
//   PATCH  accounts/:id                      updateSupplyAccountSchema -> SupplyAccountDto
//   POST   accounts/:id/routing              setAccountRoutingSchema -> SupplyAccountDto
//   POST   accounts/:id/transition           transitionAccountSchema -> SupplyAccountDto
//   POST   accounts/:id/verify               -> SupplyVerificationDto (connectivity only)
//   POST   accounts/:id/refresh-quota        -> SupplyQuotaRefreshDto
//   POST   accounts/:id/archive              supplyReasonSchema -> SupplyAccountDto (deletes nothing)
//   GET    accounts/:id/events               page of SupplyAccountEventDto
//   GET    accounts/:id/terms                -> SupplyTermDto[] (newest first)
//   POST   accounts/:id/terms                createSupplyTermSchema -> SupplyTermDto (immutable)
//   GET    accounts/:id/credential           -> SupplyCredentialDto | null
//   PUT    accounts/:id/credential           setSupplyCredentialSchema -> SupplyCredentialDto
//   POST   accounts/:id/credential/link      linkSupplyCredentialSchema -> SupplyCredentialDto
//   DELETE accounts/:id/credential           -> SupplyAccountDto (also disables routing)
//   POST   accounts/:id/renewals             createSupplyRenewalSchema -> SupplyTermDto (next term)
//   POST   accounts/bulk                     supplyBulkSchema -> SupplyBulkResultDto
//   POST   accounts/import                   supplyImportSchema -> SupplyImportResultDto
//   GET    accounts/export                   filters of `GET accounts` -> CSV file, no credential
//   GET    renewals/upcoming?days&supplierId page of SupplyRenewalDto (soonest end first)
//   GET    renewals/summary?days&supplierId  -> SupplyRenewalSummaryDto
//   GET    renewals/history?accountId        page of SupplyTermDto (renewals only, newest first)
//   GET    renewals/settings                 -> SupplyInventorySettingsDto
//   PUT    renewals/settings                 setInventorySettingsSchema -> SupplyInventorySettingsDto
//          Nothing here buys or renews at a supplier: a renewal records what an operator has paid.
//   More expenses, and a wrong purchase cost: `POST expenses` with accountId and termId, and
//   `POST expenses/:id/reverse` (economics section). Terms show the corrected cost at once.
//   GET    pools?status&search               page of SupplyPoolDto
//   POST   pools                             createSupplyPoolSchema -> SupplyPoolDto
//   GET    pools/:id                         -> SupplyPoolDto
//   PATCH  pools/:id                         updateSupplyPoolSchema -> SupplyPoolDto
//   GET    pools/:id/members                 -> SupplyPoolMemberDto[]
//   PUT    pools/:id/members/:accountId      setPoolMemberSchema -> SupplyPoolMemberDto
//   DELETE pools/:id/members/:accountId      -> { ok: true }
//   GET    quota-groups?agreementId=         -> SupplyQuotaGroupDto[]
//   POST   quota-groups                      createQuotaGroupSchema -> SupplyQuotaGroupDto
//   PATCH  quota-groups/:id                  updateQuotaGroupSchema -> SupplyQuotaGroupDto
//   GET    workspace-profiles                page of SupplyWorkspaceProfileDto (classified ones)
//   GET    workspace-profiles/:workspaceId   -> SupplyWorkspaceProfileDto (defaults if unclassified)
//   PUT    workspace-profiles/:workspaceId   setWorkspaceProfileSchema -> SupplyWorkspaceProfileDto
//
// Refusals: 409 SUPPLY_ACTION_REFUSED with details { action, reason: ReasonCode }; the same reason
// codes as `disabledReason`:
//   agreement  AGREEMENT_STATUS {status}, AGREEMENT_START_MISSING, AGREEMENT_PERIOD_ENDED
//   account    ACCOUNT_ARCHIVED, CREDENTIAL_MISSING, NO_CURRENT_TERM, AGREEMENT_NOT_APPROVED {status},
//              DEDICATED_WORKSPACE_REQUIRED, ALREADY_ENABLED, ALREADY_DISABLED,
//              TRANSITION_NOT_ALLOWED {from,to}, OPERATOR_REVIEW_REQUIRED {from,to}
//   limits     ENFORCEMENT_HOLD, LIMIT_EXHAUSTED {until}, LIMIT_IN_USE {until?}, REQUESTS_IN_FLIGHT:
//              the edit would take an account out from under a limit that applies now. Leaving a quota
//              group (account `quotaGroupId`, group `parentGroupId`), or giving an account the key or
//              the reference that such an account had.
//   identity   CREDENTIAL_OF_OTHER_ACCOUNT {accountId}, REFERENCE_OF_OTHER_ACCOUNT {accountId},
//              CREDENTIAL_OF_ARCHIVED_ACCOUNT {accountId}: one key and one reference of a supplier are
//              one account, now and in the past. Only the last one can be repeated with `takeOver`.
//              Enabling routing is refused while two accounts have the same key or reference.
//   `limits` and `identity` are listed in INVENTORY_REFUSAL_CODES.
// Other codes: 400 UNKNOWN_REFERENCE {field}, INVALID_PERIOD, CREDENTIAL_NOT_PROGRAMMATIC,
//   SECRET_NOT_ALLOWED {field} for any text of a body, names included, CSV_* (see the import),
//   QUOTA_GROUP_CYCLE; 409 NAME_TAKEN, AGREEMENT_CHANGED {version}, AGREEMENT_IN_USE, TERM_OVERLAP,
//   CAPACITY_HELD {held}, CREDENTIAL_NOT_SHAREABLE (linking one of another agreement or connection), PROVIDER_ORIGIN_CHANGED {origin},
//   REFERENCE_TAKEN {accountId?}, NO_PREVIOUS_TERM, CONNECTION_IN_USE, POOL_CLOSED, POOL_SUPPLIER, POOL_WORKSPACE; 503 supply_port_unavailable {port},
//   supply_identity_unavailable (the database was restored without its encryption key)
import { CAPACITY_SHARING_MODES, CAPACITY_SUPPLY_TYPES } from '../supply.ts';
import { AGREEMENT_STATUSES, DEDICATED_MODES, ROUTING_STRATEGIES } from '../supply.ts';
import { SUPPLY_ACCOUNT_STATES, SUPPLY_CREDENTIAL_KINDS } from '../supply.ts';
import { isoDateTime, pageQuerySchema } from './common.ts';
import { moneyStringSchema } from '../money.ts';

const supplyName = z.string().trim().min(1).max(120);
/** `reason.code` of the refusals that keep one supplier account one account, under its limits. */
export const INVENTORY_REFUSAL_CODES = [
  'CREDENTIAL_OF_OTHER_ACCOUNT',
  'CREDENTIAL_OF_ARCHIVED_ACCOUNT',
  'REFERENCE_OF_OTHER_ACCOUNT',
  'ENFORCEMENT_HOLD',
  'LIMIT_EXHAUSTED',
  'LIMIT_IN_USE',
  'REQUESTS_IN_FLIGHT',
] as const;
export type InventoryRefusalCode = (typeof INVENTORY_REFUSAL_CODES)[number];
/** Error codes of their own about the same: 409 and 503. */
export const SUPPLY_IDENTITY_ERROR_CODES = [
  'REFERENCE_TAKEN',
  'supply_identity_unavailable',
] as const;
export type SupplyIdentityErrorCode = (typeof SUPPLY_IDENTITY_ERROR_CODES)[number];

const supplyText = (max: number) => z.string().trim().min(1).max(max).nullable().optional();
const supplyId = z.string().min(1).max(64);
const supplyList = (maxItem = 120) =>
  z.array(z.string().trim().min(1).max(maxItem)).max(200).optional();
const supplyLimit = z.number().int().min(1).max(100_000).nullable().optional();
/** Any ISO 4217 code; no currency is special except that USD needs no rate. */
export const supplyCurrencySchema = z.string().regex(/^[A-Z]{3}$/, 'must be an ISO 4217 code');
/** Exact decimal amount in the original currency, never a JSON number. */
export const supplyAmountSchema = z
  .string()
  .regex(/^\d{1,18}(\.\d{1,9})?$/, 'must be a decimal amount with at most 9 fraction digits');
const supplyRateSchema = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,12})?$/, 'must be a decimal rate with at most 12 fraction digits')
  .refine((value) => /[1-9]/.test(value), 'must be greater than zero');

export const supplyReasonSchema = z.strictObject({ reason: z.string().trim().min(3).max(500) });
export type SupplyReason = z.infer<typeof supplyReasonSchema>;

// Suppliers
const supplierFields = {
  internalReference: supplyText(120),
  website: z
    .url({ protocol: /^https?$/ })
    .max(300)
    .nullable()
    .optional(),
  category: supplyText(80),
  integrationType: supplyText(80),
  supportedModels: supplyList(),
  contactReference: supplyText(200),
  notes: supplyText(4000),
};
export const createSupplierSchema = z.strictObject({
  name: supplyName,
  billingCurrency: supplyCurrencySchema,
  ...supplierFields,
});
export type CreateSupplier = z.infer<typeof createSupplierSchema>;
export const updateSupplierSchema = createSupplierSchema.partial();
export type UpdateSupplier = z.infer<typeof updateSupplierSchema>;
export const supplierQuerySchema = pageQuerySchema.extend({
  search: z.string().trim().min(1).max(120).optional(),
});
export type SupplierQuery = z.infer<typeof supplierQuerySchema>;
export const supplierSchema = z.object({
  id: z.string(),
  name: z.string(),
  internalReference: z.string().nullable(),
  website: z.string().nullable(),
  category: z.string().nullable(),
  integrationType: z.string().nullable(),
  supportedModels: z.array(z.string()),
  contactReference: z.string().nullable(),
  billingCurrency: z.string(),
  notes: z.string().nullable(),
  agreementCount: z.number().int(),
  accountCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SupplierDto = z.infer<typeof supplierSchema>;

// Agreements
const agreementFields = {
  validFrom: isoDateTime.nullable().optional(),
  validTo: isoDateTime.nullable().optional(),
  apiDistributionAllowed: z.boolean().optional(),
  studioUseAllowed: z.boolean().optional(),
  capacitySharing: z.enum(CAPACITY_SHARING_MODES).optional(),
  customerScope: z.enum(['ANY', 'RESTRICTED']).optional(),
  permittedSegments: supplyList(60),
  permittedWorkspaceIds: supplyList(64),
  dataRequirements: supplyList(60),
  authorizedUseCases: supplyList(200),
  permittedRoutingStrategies: z.array(z.enum(ROUTING_STRATEGIES)).max(20).optional(),
  geographicAvailability: supplyText(500),
  documentRef: supplyText(300),
  notes: supplyText(4000),
};
/** Defaults are the most restrictive: nothing allowed, no sharing, restricted customers. */
export const createAgreementSchema = z.strictObject({
  supplierId: supplyId,
  name: supplyName,
  ...agreementFields,
});
export type CreateAgreement = z.infer<typeof createAgreementSchema>;
export const updateAgreementSchema = z.strictObject({
  name: supplyName.optional(),
  ...agreementFields,
});
export type UpdateAgreement = z.infer<typeof updateAgreementSchema>;
export const approveAgreementSchema = z.strictObject({
  /** The version the operator read; a later edit makes the approval fail. */
  version: z.number().int().min(1),
  documentRef: z.string().trim().min(3).max(300),
  /** The operator's own statement of what was verified. */
  attestation: z.string().trim().min(10).max(2000),
});
export type ApproveAgreement = z.infer<typeof approveAgreementSchema>;
export const agreementQuerySchema = pageQuerySchema.extend({
  supplierId: supplyId.optional(),
  status: z.enum(AGREEMENT_STATUSES).optional(),
  search: z.string().trim().min(1).max(120).optional(),
});
export type AgreementQuery = z.infer<typeof agreementQuerySchema>;
export const agreementApprovalSchema = z.object({
  id: z.string(),
  agreementVersion: z.number().int(),
  documentRef: z.string(),
  attestation: z.string(),
  approvedByUserId: z.string(),
  approvedByName: z.string(),
  approvedAt: z.string(),
});
export type SupplierAgreementApprovalDto = z.infer<typeof agreementApprovalSchema>;
export const supplierAgreementSchema = z.object({
  id: z.string(),
  supplierId: z.string(),
  supplierName: z.string(),
  name: z.string(),
  status: z.enum(AGREEMENT_STATUSES),
  version: z.number().int(),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  apiDistributionAllowed: z.boolean(),
  studioUseAllowed: z.boolean(),
  capacitySharing: z.enum(CAPACITY_SHARING_MODES),
  customerScope: z.enum(['ANY', 'RESTRICTED']),
  permittedSegments: z.array(z.string()),
  permittedWorkspaceIds: z.array(z.string()),
  dataRequirements: z.array(z.string()),
  authorizedUseCases: z.array(z.string()),
  permittedRoutingStrategies: z.array(z.string()),
  geographicAvailability: z.string().nullable(),
  documentRef: z.string().nullable(),
  notes: z.string().nullable(),
  /** The approval in force; `null` unless APPROVED. */
  approval: agreementApprovalSchema.nullable(),
  accountCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** edit, submit, approve, suspend, terminate */
  allowedActions: z.array(allowedActionSchema),
});
export type SupplierAgreementDto = z.infer<typeof supplierAgreementSchema>;

// Plans
export const SUPPLY_BILLING_CYCLES = ['MONTHLY', 'QUARTERLY', 'ANNUAL', 'CUSTOM'] as const;
const planFields = {
  /** Required for CUSTOM, refused otherwise. */
  cycleDays: z.number().int().min(1).max(3660).nullable().optional(),
  listPrice: supplyAmountSchema.nullable().optional(),
  supportedModels: supplyList(),
  modalities: supplyList(40),
  notes: supplyText(4000),
};
export const createSupplyPlanSchema = z.strictObject({
  supplierId: supplyId,
  name: supplyName,
  billingCycle: z.enum(SUPPLY_BILLING_CYCLES),
  currency: supplyCurrencySchema,
  ...planFields,
});
export type CreateSupplyPlan = z.infer<typeof createSupplyPlanSchema>;
export const updateSupplyPlanSchema = createSupplyPlanSchema
  .omit({ supplierId: true })
  .partial()
  .extend({ archived: z.boolean().optional() });
export type UpdateSupplyPlan = z.infer<typeof updateSupplyPlanSchema>;
const queryFlag = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();
export const supplyPlanQuerySchema = pageQuerySchema.extend({
  supplierId: supplyId.optional(),
  includeArchived: queryFlag,
});
export type SupplyPlanQuery = z.infer<typeof supplyPlanQuerySchema>;
export const supplyPlanSchema = z.object({
  id: z.string(),
  supplierId: z.string(),
  supplierName: z.string(),
  name: z.string(),
  billingCycle: z.enum(SUPPLY_BILLING_CYCLES),
  cycleDays: z.number().int().nullable(),
  /** In `currency`, decimal string. */
  listPrice: z.string().nullable(),
  currency: z.string(),
  supportedModels: z.array(z.string()),
  modalities: z.array(z.string()),
  notes: z.string().nullable(),
  accountCount: z.number().int(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SupplyPlanDto = z.infer<typeof supplyPlanSchema>;

// Accounts
/** Whole days before a term ends, stored without repeats, largest first. Empty = no warning. */
export const warningDaysSchema = z
  .array(z.number().int().min(1).max(365))
  .max(10)
  .transform((days) => [...new Set(days)].sort((a, b) => b - a));
const accountFields = {
  planId: supplyId.nullable().optional(),
  supplierAccountReference: supplyText(200),
  /** Masked before it is stored; the full address is kept nowhere. */
  accountEmail: z.email().max(254).nullable().optional(),
  dedicatedWorkspaceId: supplyId.nullable().optional(),
  quotaGroupId: supplyId.nullable().optional(),
  maxConcurrency: supplyLimit,
  /** `null` = every model of the provider's routes. */
  supportedModelIds: z.array(supplyId).min(1).max(200).nullable().optional(),
  modalities: supplyList(40),
  /** The supplier-side setting as known to the operator. MuxAI never renews or buys. */
  autoRenewal: z.boolean().optional(),
  renewalDate: z.iso.date().nullable().optional(),
  /** `null` = the general setting. */
  warningDays: warningDaysSchema.nullable().optional(),
  notes: supplyText(4000),
};
export const createSupplyAccountSchema = z.strictObject({
  displayName: supplyName,
  agreementId: supplyId,
  /** An existing technical connection (`/api/admin/providers`). */
  providerId: supplyId,
  supplyType: z.enum(CAPACITY_SUPPLY_TYPES),
  ...accountFields,
});
export type CreateSupplyAccount = z.infer<typeof createSupplyAccountSchema>;
export const updateSupplyAccountSchema = z.strictObject({
  displayName: supplyName.optional(),
  /** Only before the account was verified, and it removes the stored credential. */
  providerId: supplyId.optional(),
  ...accountFields,
});
export type UpdateSupplyAccount = z.infer<typeof updateSupplyAccountSchema>;
export const setAccountRoutingSchema = z.strictObject({ enabled: z.boolean() });
export type SetAccountRouting = z.infer<typeof setAccountRoutingSchema>;
export const transitionAccountSchema = z.strictObject({
  to: z.enum(SUPPLY_ACCOUNT_STATES),
  reason: z.string().trim().min(3).max(500),
});
export type TransitionAccount = z.infer<typeof transitionAccountSchema>;
export const supplyAccountQuerySchema = pageQuerySchema.extend({
  /** Display name, supplier account reference or ID. */
  search: z.string().trim().min(1).max(120).optional(),
  supplierId: supplyId.optional(),
  agreementId: supplyId.optional(),
  providerId: supplyId.optional(),
  planId: supplyId.optional(),
  poolId: supplyId.optional(),
  quotaGroupId: supplyId.optional(),
  dedicatedWorkspaceId: supplyId.optional(),
  supplyType: z.enum(CAPACITY_SUPPLY_TYPES).optional(),
  state: z.enum(SUPPLY_ACCOUNT_STATES).optional(),
  routingEnabled: queryFlag,
  /** The current term ends before this time. */
  expiresBefore: isoDateTime.optional(),
  /** Archived accounts are left out unless asked for (or `state=ARCHIVED`). */
  includeArchived: queryFlag,
  sort: z.enum(['newest', 'name']).default('newest'),
});
export type SupplyAccountQuery = z.infer<typeof supplyAccountQuerySchema>;
export const supplyAccountSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  supplierId: z.string(),
  supplierName: z.string(),
  agreementId: z.string(),
  agreementName: z.string(),
  agreementStatus: z.enum(AGREEMENT_STATUSES),
  planId: z.string().nullable(),
  planName: z.string().nullable(),
  providerId: z.string(),
  /** Where a credential of this account is sent. `null` = the connection does not exist (any more). */
  providerOrigin: z.string().nullable(),
  supplyType: z.enum(CAPACITY_SUPPLY_TYPES),
  /** A reference, never the secret. */
  credentialId: z.string().nullable(),
  supplierAccountReference: z.string().nullable(),
  maskedEmail: z.string().nullable(),
  state: z.enum(SUPPLY_ACCOUNT_STATES),
  stateChangedAt: z.string(),
  routingEnabled: z.boolean(),
  dedicatedWorkspaceId: z.string().nullable(),
  quotaGroupId: z.string().nullable(),
  maxConcurrency: z.number().int().nullable(),
  supportedModelIds: z.array(z.string()).nullable(),
  modalities: z.array(z.string()),
  autoRenewal: z.boolean(),
  renewalDate: z.string().nullable(),
  /** The account's own warning days; `null` = the general setting. */
  warningDays: z.array(z.number().int()).nullable(),
  poolIds: z.array(z.string()),
  /** `null` = no term covers this moment. */
  currentTerm: z
    .object({
      id: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
      /** USD, with every correction so far; `null` = the economics area is not available. */
      currentLandedCost: z.string().nullable(),
    })
    .nullable(),
  activatedAt: z.string().nullable(),
  lastVerifiedAt: z.string().nullable(),
  lastVerificationOk: z.boolean().nullable(),
  lastQuotaSyncAt: z.string().nullable(),
  notes: z.string().nullable(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** edit, set_credential, add_term, verify, refresh_quota, enable_routing, disable_routing,
   *  archive, transition:<STATE> */
  allowedActions: z.array(allowedActionSchema),
});
export type SupplyAccountDto = z.infer<typeof supplyAccountSchema>;
export const supplyAccountEventSchema = z.object({
  id: z.string(),
  /** `null` = the account was created. */
  fromState: z.enum(SUPPLY_ACCOUNT_STATES).nullable(),
  toState: z.enum(SUPPLY_ACCOUNT_STATES),
  causeKind: z.string(),
  actorUserId: z.string().nullable(),
  reason: z.string(),
  incidentId: z.string().nullable(),
  occurredAt: z.string(),
});
export type SupplyAccountEventDto = z.infer<typeof supplyAccountEventSchema>;
export interface SupplyVerificationDto {
  ok: boolean;
  /** SupplyFailureClass when the check failed and the class is known. */
  failureClass: string | null;
  detail: string | null;
  account: SupplyAccountDto;
}
export interface SupplyQuotaRefreshDto {
  /** false = the supplier documents no quota report; `reason` says so. */
  supported: boolean;
  reason: string | null;
  windows: number;
  account: SupplyAccountDto;
}

// Terms. A correction is an expense or credit of the economics area, never an edit.
const termFields = {
  endsAt: isoDateTime,
  /** When it was paid; not in the future. */
  purchasedAt: isoDateTime,
  currency: supplyCurrencySchema,
  /** USD per one unit of `currency` when paid. Required unless the currency is USD. */
  rateToUsd: supplyRateSchema.optional(),
  price: supplyAmountSchema,
  procurementTax: supplyAmountSchema.default('0'),
  initialVerification: supplyAmountSchema.default('0'),
  repeatedVerification: supplyAmountSchema.default('0'),
  otherCosts: supplyAmountSchema.default('0'),
  reference: supplyText(200),
  note: supplyText(1000),
};
const rateMatchesCurrency = (term: { currency: string; rateToUsd?: string | undefined }) =>
  (term.currency === 'USD') === (term.rateToUsd === undefined);
const RATE_ISSUE = {
  path: ['rateToUsd'],
  message: 'required for a currency other than USD, and only then',
};
/** Inclusive start, exclusive end. */
export const createSupplyTermSchema = z
  .strictObject({ startsAt: isoDateTime, ...termFields })
  .refine(rateMatchesCurrency, RATE_ISSUE);
export type CreateSupplyTerm = z.infer<typeof createSupplyTermSchema>;
/** Without `startsAt` the renewal continues where the last term ends. */
export const createSupplyRenewalSchema = z
  .strictObject({ startsAt: isoDateTime.optional(), ...termFields })
  .refine(rateMatchesCurrency, RATE_ISSUE);
export type CreateSupplyRenewal = z.infer<typeof createSupplyRenewalSchema>;
export const supplyTermSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  agreementId: z.string(),
  /** 1 = purchase, higher = renewal. */
  sequence: z.number().int(),
  startsAt: z.string(),
  endsAt: z.string(),
  purchasedAt: z.string(),
  currency: z.string(),
  rateToUsd: z.string(),
  price: z.string(),
  procurementTax: z.string(),
  initialVerification: z.string(),
  repeatedVerification: z.string(),
  otherCosts: z.string(),
  /** USD when the term was recorded. */
  landedCost: moneyStringSchema,
  /** USD with every later expense, refund and correction; `null` = not available. */
  currentLandedCost: moneyStringSchema.nullable(),
  reference: z.string().nullable(),
  note: z.string().nullable(),
  createdByUserId: z.string(),
  createdAt: z.string(),
});
export type SupplyTermDto = z.infer<typeof supplyTermSchema>;

// Renewals
export const supplyRenewalQuerySchema = pageQuerySchema.extend({
  /** Terms ending within this many days, and terms already ended without a successor. */
  days: z.coerce.number().int().min(1).max(365).default(30),
  supplierId: supplyId.optional(),
});
export type SupplyRenewalQuery = z.infer<typeof supplyRenewalQuerySchema>;
export const supplyRenewalHistoryQuerySchema = pageQuerySchema.extend({
  accountId: supplyId.optional(),
});
export type SupplyRenewalHistoryQuery = z.infer<typeof supplyRenewalHistoryQuerySchema>;
export const supplyRenewalSchema = z.object({
  accountId: z.string(),
  accountName: z.string(),
  accountState: z.enum(SUPPLY_ACCOUNT_STATES),
  supplierId: z.string(),
  supplierName: z.string(),
  planId: z.string().nullable(),
  planName: z.string().nullable(),
  termId: z.string(),
  endsAt: z.string(),
  /** Started days left; 0 = ended. */
  daysLeft: z.number().int(),
  /** The supplier-side setting as recorded, not something MuxAI does. */
  autoRenewal: z.boolean(),
  renewalDate: z.string().nullable(),
  /** An estimate of the next payment. `usd` is `null` when it cannot be converted or is unknown. */
  budget: z.object({
    basis: z.enum(['LAST_LANDED_COST', 'PLAN_LIST_PRICE', 'UNKNOWN']),
    usd: moneyStringSchema.nullable(),
  }),
  /** The plan's list price, in its own currency. */
  listPrice: z.object({ amount: z.string(), currency: z.string() }).nullable(),
});
export type SupplyRenewalDto = z.infer<typeof supplyRenewalSchema>;
export const supplyRenewalSummarySchema = z.object({
  days: z.number().int(),
  count: z.number().int(),
  /** Already ended without a successor; part of `count`. */
  ended: z.number().int(),
  /** Sum of the known budgets. */
  budgetUsd: moneyStringSchema,
  /** Renewals whose budget is not in the sum. */
  unknownBudgets: z.number().int(),
});
export type SupplyRenewalSummaryDto = z.infer<typeof supplyRenewalSummarySchema>;
export const DEFAULT_EXPIRY_WARNING_DAYS = [14, 7, 3, 1] as const;
export const setInventorySettingsSchema = z.strictObject({ warningDays: warningDaysSchema });
export type SetInventorySettings = z.infer<typeof setInventorySettingsSchema>;
export interface SupplyInventorySettingsDto {
  warningDays: number[];
  /** `null` = the defaults, never changed. */
  updatedAt: string | null;
}

// Bulk: every row on its own, so one refusal does not undo the others
const bulkIds = z
  .array(supplyId)
  .min(1)
  .max(200)
  .refine((ids) => new Set(ids).size === ids.length, 'an account is listed twice');
const bulkReason = z.string().trim().min(3).max(500);
export const supplyBulkSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('enable_routing'), accountIds: bulkIds }),
  z.strictObject({ action: z.literal('disable_routing'), accountIds: bulkIds }),
  z.strictObject({
    action: z.literal('add_to_pool'),
    accountIds: bulkIds,
    poolId: supplyId,
    weight: z.number().int().min(1).max(10_000).default(1),
    priority: z.number().int().min(0).max(10_000).default(100),
  }),
  z.strictObject({
    action: z.literal('remove_from_pool'),
    accountIds: bulkIds,
    poolId: supplyId,
  }),
  z.strictObject({
    action: z.literal('transition'),
    accountIds: bulkIds,
    to: z.enum(SUPPLY_ACCOUNT_STATES),
    reason: bulkReason,
  }),
  z.strictObject({ action: z.literal('archive'), accountIds: bulkIds, reason: bulkReason }),
  z.strictObject({
    action: z.literal('set_warning_days'),
    accountIds: bulkIds,
    warningDays: warningDaysSchema.nullable(),
  }),
]);
export type SupplyBulk = z.infer<typeof supplyBulkSchema>;
/** `row` is the position in `accountIds`, from 0. `code` is an error code or a refusal reason. */
export interface SupplyBulkResultDto {
  succeeded: number;
  failed: number;
  rows: RowResult[];
}

// CSV import of inventory metadata. No secret ever enters through a file.
/** Columns the import knows. Any other column is refused, so nothing is silently dropped. */
export const SUPPLY_IMPORT_COLUMNS = [
  'supplierAccountReference',
  'displayName',
  'agreementId',
  'providerId',
  'supplyType',
  'planId',
  'accountEmail',
  'dedicatedWorkspaceId',
  'quotaGroupId',
  'maxConcurrency',
  'supportedModelIds',
  'modalities',
  'autoRenewal',
  'renewalDate',
  'notes',
  'termStartsAt',
  'termEndsAt',
  'purchasedAt',
  'currency',
  'rateToUsd',
  'price',
  'procurementTax',
  'initialVerification',
  'repeatedVerification',
  'otherCosts',
  'termReference',
] as const;
export const SUPPLY_IMPORT_REQUIRED = [
  'supplierAccountReference',
  'displayName',
  'agreementId',
  'providerId',
  'supplyType',
] as const;
export const MAX_IMPORT_ROWS = 500;
/**
 * Lists inside a cell are separated by `|`; dates are ISO (a date alone means 00:00 UTC). The term
 * columns are all empty or make one complete purchase term.
 * The whole file is refused (400) with CSV_INVALID { line }, CSV_SECRET_COLUMN { column },
 * CSV_UNKNOWN_COLUMN { column }, CSV_DUPLICATE_COLUMN { column }, CSV_MISSING_COLUMN { column },
 * CSV_EMPTY or CSV_TOO_MANY_ROWS { max }.
 */
export const supplyImportSchema = z.strictObject({
  csv: z.string().min(1).max(900_000),
  /** Checks every row against the real rules and stores nothing. */
  dryRun: z.boolean(),
});
export type SupplyImport = z.infer<typeof supplyImportSchema>;
/**
 * `row` counts data rows from 1. Codes of failed rows: VALIDATION_ERROR, SECRET_NOT_ALLOWED,
 * DUPLICATE_ROW, UNKNOWN_REFERENCE, REFERENCE_TAKEN or a refusal reason, with the column in `field`.
 * An account the agreement already has under this reference is left as it is: ok, ALREADY_EXISTS.
 */
export interface SupplyImportResultDto {
  dryRun: boolean;
  created: number;
  unchanged: number;
  failed: number;
  rows: RowResult[];
}

// Credentials: write-only
const supplySecret = z.string().trim().min(8).max(20_000);
export const supplyCredentialInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('API_KEY'), fields: z.strictObject({ apiKey: supplySecret }) }),
  z.strictObject({
    kind: z.literal('OAUTH_CLIENT'),
    fields: z.strictObject({
      clientId: z.string().trim().min(1).max(500),
      clientSecret: supplySecret,
    }),
  }),
  z.strictObject({
    kind: z.literal('SERVICE_ACCOUNT'),
    /** The key document the supplier issues for a service account, as text. */
    fields: z.strictObject({ serviceAccountKey: supplySecret }),
  }),
  z.strictObject({
    kind: z.literal('DOCUMENTED_TOKEN'),
    fields: z.strictObject({ accessToken: supplySecret }),
  }),
]);
/**
 * `providerOrigin` of the account as shown to the operator. When it is no longer the address of the
 * connection, nothing is stored: 409 PROVIDER_ORIGIN_CHANGED. Every form sends it; without it the
 * address is not compared.
 */
const expectedOrigin = z.string().min(1).max(2000).nullable().optional();
/**
 * Takes the key of an archived account over, audited with the reason. Refused while a hold, a
 * used-up limit or usage in a current window stands against that account.
 */
const takeOver = z.strictObject({ reason: z.string().trim().min(3).max(500) }).optional();
export const setSupplyCredentialSchema = z.strictObject({
  expectedOrigin,
  credential: supplyCredentialInputSchema,
  takeOver,
});
export type SetSupplyCredential = z.infer<typeof setSupplyCredentialSchema>;
/** The stored credential of an archived account of the same agreement and connection. */
export const linkSupplyCredentialSchema = z.strictObject({
  credentialId: supplyId,
  expectedOrigin,
  takeOver,
});
export type LinkSupplyCredential = z.infer<typeof linkSupplyCredentialSchema>;
export const supplyCredentialSchema = z.object({
  kind: z.enum(SUPPLY_CREDENTIAL_KINDS),
  last4: z.string().nullable(),
  updatedAt: z.string(),
});
export type SupplyCredentialDto = z.infer<typeof supplyCredentialSchema>;

// Pools. Strategy, capacity reserve, minimum margin, cost and fallback rules are the routing policy.
export const SUPPLY_POOL_STATUSES = ['ACTIVE', 'PAUSED', 'ARCHIVED'] as const;
const poolFields = {
  description: supplyText(1000),
  dedicatedWorkspaceId: supplyId.nullable().optional(),
  sharedOverflowAllowed: z.boolean().optional(),
  /** `null` = no explicit list (any workspace the agreements permit). */
  authorizedWorkspaceIds: z.array(supplyId).max(1000).nullable().optional(),
  /** `null` = every model the accounts support. */
  modelIds: z.array(supplyId).min(1).max(200).nullable().optional(),
  /** Empty = any supplier. */
  eligibleSupplierIds: z.array(supplyId).max(200).optional(),
  priority: z.number().int().min(0).max(10_000).optional(),
  maxConcurrency: supplyLimit,
  allowDegraded: z.boolean().optional(),
};
export const createSupplyPoolSchema = z.strictObject({ name: supplyName, ...poolFields });
export type CreateSupplyPool = z.infer<typeof createSupplyPoolSchema>;
export const updateSupplyPoolSchema = z.strictObject({
  name: supplyName.optional(),
  status: z.enum(SUPPLY_POOL_STATUSES).optional(),
  ...poolFields,
});
export type UpdateSupplyPool = z.infer<typeof updateSupplyPoolSchema>;
export const supplyPoolQuerySchema = pageQuerySchema.extend({
  status: z.enum(SUPPLY_POOL_STATUSES).optional(),
  search: z.string().trim().min(1).max(120).optional(),
});
export type SupplyPoolQuery = z.infer<typeof supplyPoolQuerySchema>;
export const supplyPoolSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: z.enum(SUPPLY_POOL_STATUSES),
  dedicatedWorkspaceId: z.string().nullable(),
  sharedOverflowAllowed: z.boolean(),
  authorizedWorkspaceIds: z.array(z.string()).nullable(),
  modelIds: z.array(z.string()).nullable(),
  eligibleSupplierIds: z.array(z.string()),
  priority: z.number().int(),
  maxConcurrency: z.number().int().nullable(),
  allowDegraded: z.boolean(),
  memberCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** edit, add_member */
  allowedActions: z.array(allowedActionSchema),
});
export type SupplyPoolDto = z.infer<typeof supplyPoolSchema>;
/** Creates or replaces the membership. */
export const setPoolMemberSchema = z.strictObject({
  weight: z.number().int().min(1).max(10_000).default(1),
  /** Lower is preferred. */
  priority: z.number().int().min(0).max(10_000).default(100),
  enabled: z.boolean().default(true),
});
export type SetPoolMember = z.infer<typeof setPoolMemberSchema>;
export const supplyPoolMemberSchema = z.object({
  poolId: z.string(),
  accountId: z.string(),
  accountName: z.string(),
  accountState: z.enum(SUPPLY_ACCOUNT_STATES),
  routingEnabled: z.boolean(),
  weight: z.number().int(),
  priority: z.number().int(),
  enabled: z.boolean(),
});
export type SupplyPoolMemberDto = z.infer<typeof supplyPoolMemberSchema>;

// Quota groups: one shared contractual limit; quotas themselves are the capacity section
const quotaGroupFields = {
  parentGroupId: supplyId.nullable().optional(),
  maxConcurrency: supplyLimit,
  notes: supplyText(2000),
};
export const createQuotaGroupSchema = z.strictObject({
  agreementId: supplyId,
  name: supplyName,
  ...quotaGroupFields,
});
export type CreateQuotaGroup = z.infer<typeof createQuotaGroupSchema>;
export const updateQuotaGroupSchema = z.strictObject({
  name: supplyName.optional(),
  ...quotaGroupFields,
});
export type UpdateQuotaGroup = z.infer<typeof updateQuotaGroupSchema>;
export const quotaGroupQuerySchema = z.object({ agreementId: supplyId.optional() });
export type QuotaGroupQuery = z.infer<typeof quotaGroupQuerySchema>;
export const supplyQuotaGroupSchema = z.object({
  id: z.string(),
  agreementId: z.string(),
  parentGroupId: z.string().nullable(),
  name: z.string(),
  maxConcurrency: z.number().int().nullable(),
  notes: z.string().nullable(),
  accountCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SupplyQuotaGroupDto = z.infer<typeof supplyQuotaGroupSchema>;

// Workspace profiles
export const setWorkspaceProfileSchema = z.strictObject({
  segment: z.string().trim().min(1).max(60).nullable(),
  dataTags: z.array(z.string().trim().min(1).max(60)).max(50),
  dedicatedMode: z.enum(DEDICATED_MODES),
});
export type SetWorkspaceProfile = z.infer<typeof setWorkspaceProfileSchema>;
export const supplyWorkspaceProfileSchema = setWorkspaceProfileSchema.extend({
  workspaceId: z.string(),
  workspaceName: z.string().nullable(),
  /** `null` = never classified. */
  updatedAt: z.string().nullable(),
});
export type SupplyWorkspaceProfileDto = z.infer<typeof supplyWorkspaceProfileSchema>;

// ---------- VEGA: capacity ----------
//
// Paths are relative to /api/admin/supply. Pages take ?cursor&limit. Bodies are strict.
// Text of an operator (reason, detail, label) that looks like a key or a login is refused with
// 400 SECRET_NOT_ALLOWED { field }: it would be stored in the clear.
//
//   GET    quota-definitions?scope&scopeId&includeArchived   page of QuotaDefinitionDto
//   POST   quota-definitions                createQuotaDefinitionSchema -> QuotaDefinitionDto
//   GET    quota-definitions/:id            -> QuotaDefinitionDto
//   PATCH  quota-definitions/:id            updateQuotaDefinitionSchema -> QuotaDefinitionDto
//          What decides how usage is counted cannot change: archive it and create another.
//   POST   quota-definitions/:id/archive    -> QuotaDefinitionDto (deletes nothing)
//   GET    accounts/:id/quota?modelId=      -> AccountQuotaDto
//   GET    accounts/:id/snapshots           page of QuotaSnapshotDto (newest first)
//   POST   accounts/:id/snapshots           confirmQuotaSchema -> { ok: true }
//          A figure the operator read at the supplier. Older than the last report: kept as history.
//   GET    reconciliations?accountId&definitionId   page of QuotaReconciliationDto (newest first)
//   GET    holds?includeLifted              page of SupplyHoldDto (newest first)
//   POST   holds                            createSupplyHoldSchema -> SupplyHoldDto
//   POST   holds/:id/lift                   liftSupplyHoldSchema -> SupplyHoldDto
//   GET    capacity/invariants              -> CapacityInvariantDto[] (empty = correct)
//   GET    quota-summaries?accountIds=a,b   -> AccountQuotaSummaryDto[] (at most 100; unknown IDs are missing)
//   GET    usage?from&to&groupBy            -> SupplyUsageDto
//          groupBy=group: usage of an account in nested groups appears in each of them, so rows
//          may add up to more than `totals`.
//   GET    capacity/reservations?state&accountId   page of CapacityReservationDto (newest first)
//          state=RECONCILE: attempts whose result was lost; their whole hold counts as an estimate.
//   POST   capacity/reservations/:id/resolve   resolveCapacityReservationSchema -> CapacityReservationDto
//
// Codes: 400 UNKNOWN_REFERENCE {field}, 409 QUOTA_ARCHIVED, HOLD_ALREADY_LIFTED,
//   CAPACITY_NOT_IN_RECONCILE, LIMIT_EXHAUSTED {until} (a limit is not archived while the supplier
//   says that it is used up).
// A new definition starts with what its scope already used in its first window.
import { ENFORCEMENT_HOLD_CAUSES, QUOTA_SCOPES, QUOTA_UNITS as quotaUnits } from '../supply.ts';
import { CAPACITY_RESERVATION_STATES, QUOTA_WINDOW_KINDS, STALE_POLICIES } from '../supply.ts';
import { wholeAmountStringSchema as quotaFigureSchema } from '../money.ts';

const quotaAmount = z.string().regex(/^\d{1,18}$/, 'must be a whole number');
const quotaSeconds = z
  .number()
  .int()
  .min(1)
  .max(366 * 86_400);
/** In millionths. */
const quotaRate = z.string().regex(/^\d{1,15}$/, 'must be a whole number of millionths');

export const quotaWindowRuleSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('FIXED'),
    seconds: quotaSeconds,
    /** Any moment at which a window starts. Default: aligned to 1970-01-01T00:00Z. */
    anchorAt: isoDateTime.optional(),
  }),
  z.strictObject({
    kind: z.literal('ROLLING'),
    seconds: quotaSeconds,
    /** Usage is freed up to one bucket late, never early. Default: a sixtieth of the window. */
    bucketSeconds: quotaSeconds.optional(),
  }),
  z.strictObject({
    kind: z.literal('CALENDAR'),
    unit: z.enum(['DAY', 'WEEK', 'MONTH']),
    /** IANA name. */
    timeZone: z.string().min(1).max(64),
    /** WEEK: 1 (Monday) to 7. MONTH: 1 to 31, the last day in shorter months. Default 1. */
    anchorDay: z.number().int().min(1).max(31).optional(),
  }),
  z.strictObject({
    kind: z.literal('SUPPLIER_SCHEDULE'),
    /** Unknown: the quota counts as stale until a report or an operator states it. */
    nextResetAt: isoDateTime.nullable().default(null),
  }),
]);

export const quotaCoefficientsSchema = z.partialRecord(
  z.enum([
    'requests',
    'inputTokens',
    'cachedInputTokens',
    'cacheWriteTokens',
    'outputTokens',
    'images',
    'audioMs',
    'videoMs',
  ]),
  quotaRate,
);

const quotaSettings = {
  label: z.string().trim().min(1).max(120).nullable(),
  allowance: quotaAmount,
  supplierKey: z.string().trim().min(1).max(120).nullable(),
  /** Usage reports are expected; without a recent one the quota is stale. */
  syncExpected: z.boolean(),
  staleAfterSeconds: quotaSeconds.nullable(),
  stalePolicy: z.enum(STALE_POLICIES),
  /** Part of the allowance not used while the quota is stale. */
  safetyMarginBps: z.number().int().min(0).max(10_000),
};

export const createQuotaDefinitionSchema = z
  .strictObject({
    scope: z.enum(QUOTA_SCOPES),
    scopeId: z.string().min(1).max(64),
    unit: z.enum(quotaUnits),
    /** Empty = every model; a list = one quota shared by these models. */
    modelIds: z.array(z.string().min(1).max(200)).max(200).default([]),
    window: quotaWindowRuleSchema,
    /** Only for INFERENCE_UNITS, CREDITS and CUSTOM: units per usage dimension, in millionths. */
    coefficients: quotaCoefficientsSchema.default({}),
    /** Model ID -> multiplier in millionths; missing = 1. */
    modelMultipliers: z.record(z.string().min(1).max(200), quotaRate).default({}),
    allowance: quotaSettings.allowance,
    label: quotaSettings.label.default(null),
    supplierKey: quotaSettings.supplierKey.default(null),
    syncExpected: quotaSettings.syncExpected.default(false),
    staleAfterSeconds: quotaSettings.staleAfterSeconds.default(null),
    stalePolicy: quotaSettings.stalePolicy.default('REDUCE_WHEN_STALE'),
    safetyMarginBps: quotaSettings.safetyMarginBps.default(2_000),
  })
  .superRefine((value, ctx) => {
    const custom = ['INFERENCE_UNITS', 'CREDITS', 'CUSTOM'].includes(value.unit);
    const counts = Object.values(value.coefficients).some((rate) => /[1-9]/.test(rate));
    if (custom !== counts) {
      ctx.addIssue({
        code: 'custom',
        path: ['coefficients'],
        message: custom ? 'this unit needs coefficients' : 'this unit has no coefficients',
      });
    }
    if (
      value.window.kind === 'ROLLING' &&
      (value.window.bucketSeconds ?? 0) > value.window.seconds
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['window', 'bucketSeconds'],
        message: 'must not be longer than the window',
      });
    }
    if (
      value.window.kind === 'CALENDAR' &&
      (value.window.anchorDay ?? 1) > ANCHOR_DAYS[value.window.unit]
    ) {
      ctx.addIssue({ code: 'custom', path: ['window', 'anchorDay'], message: 'is out of range' });
    }
  });
const ANCHOR_DAYS = { DAY: 1, WEEK: 7, MONTH: 31 };
export type CreateQuotaDefinition = z.output<typeof createQuotaDefinitionSchema>;

export const updateQuotaDefinitionSchema = z
  .strictObject({
    ...quotaSettings,
    /** SUPPLIER_SCHEDULE only. */
    nextResetAt: isoDateTime,
  })
  .partial();
export type UpdateQuotaDefinition = z.infer<typeof updateQuotaDefinitionSchema>;

export const quotaDefinitionQuerySchema = pageQuerySchema.extend({
  scope: z.enum(QUOTA_SCOPES).optional(),
  scopeId: z.string().min(1).max(64).optional(),
  includeArchived: z.stringbool().default(false),
});
export type QuotaDefinitionQuery = z.output<typeof quotaDefinitionQuerySchema>;

export const quotaDefinitionSchema = z.object({
  id: z.string(),
  scope: z.enum(QUOTA_SCOPES),
  scopeId: z.string(),
  unit: z.enum(quotaUnits),
  modelIds: z.array(z.string()),
  window: quotaWindowRuleSchema,
  coefficients: quotaCoefficientsSchema,
  modelMultipliers: z.record(z.string(), quotaRate),
  ...quotaSettings,
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  archivedAt: isoDateTime.nullable(),
  allowedActions: z.array(allowedActionSchema),
});
export type QuotaDefinitionDto = z.infer<typeof quotaDefinitionSchema>;

/** One window as it is now. `consumed` is only as certain as `usageSource` and `confidence` say. */
export const quotaWindowSchema = z.object({
  definitionId: z.string(),
  scope: z.enum(QUOTA_SCOPES),
  scopeId: z.string(),
  unit: z.enum(quotaUnits),
  windowKind: z.enum(QUOTA_WINDOW_KINDS),
  /** Size of a FIXED or ROLLING window; otherwise `null`. */
  windowSeconds: z.number().int().nullable(),
  /** CALENDAR only. */
  calendarUnit: z.enum(['DAY', 'WEEK', 'MONTH']).nullable(),
  modelIds: z.array(z.string()).nullable(),
  label: z.string().nullable(),
  allowance: quotaFigureSchema,
  usableAllowance: quotaFigureSchema,
  consumed: quotaFigureSchema,
  reserved: quotaFigureSchema,
  available: quotaFigureSchema,
  windowStart: isoDateTime,
  windowEnd: isoDateTime.nullable(),
  nextResetAt: isoDateTime.nullable(),
  lastSyncAt: isoDateTime.nullable(),
  usageSource: usageSourceSchema,
  confidence: usageConfidenceSchema,
  stale: z.boolean(),
  exhaustedUntil: isoDateTime.nullable(),
});
export type QuotaWindowDto = z.infer<typeof quotaWindowSchema>;

export const supplyHoldSchema = z.object({
  id: z.string(),
  scope: z.enum(QUOTA_SCOPES),
  scopeId: z.string(),
  cause: z.enum(ENFORCEMENT_HOLD_CAUSES),
  originAccountId: z.string().nullable(),
  incidentId: z.string().nullable(),
  detail: z.string(),
  placedAt: isoDateTime,
  liftedAt: isoDateTime.nullable(),
  liftedByUserId: z.string().nullable(),
  liftReason: z.string().nullable(),
  allowedActions: z.array(allowedActionSchema),
});
export type SupplyHoldDto = z.infer<typeof supplyHoldSchema>;

export const accountQuotaSchema = z.object({
  accountId: z.string(),
  /** Whether the smallest request would be admitted now, on capacity grounds alone. */
  admits: z.boolean(),
  /** `code` is a capacity refusal reason; params: scope, scopeId, definitionId, limit, holdId. */
  refusal: z.object({ reason: reasonCodeSchema, resetsAt: isoDateTime.nullable() }).nullable(),
  inFlight: z.number().int().nonnegative(),
  maxConcurrency: z.number().int().nullable(),
  windows: z.array(quotaWindowSchema),
  tightest: z
    .object({
      definitionId: z.string(),
      remaining: quotaFigureSchema,
      utilizationBps: z.number().int(),
    })
    .nullable(),
  confidence: usageConfidenceSchema,
  openHoldIds: z.array(z.string()),
});
export type AccountQuotaDto = z.infer<typeof accountQuotaSchema>;

/** For lists of accounts: the quota without its windows, except the one with the least headroom. */
export const accountQuotaSummarySchema = accountQuotaSchema
  .omit({ windows: true, tightest: true })
  .extend({
    /** `null` when no limit is defined; such an account serves nothing. */
    tightest: quotaWindowSchema.extend({ utilizationBps: z.number().int() }).nullable(),
  });
export type AccountQuotaSummaryDto = z.infer<typeof accountQuotaSummarySchema>;

export const quotaSummariesQuerySchema = z.object({
  accountIds: z
    .string()
    .transform((value) => [...new Set(value.split(',').filter(Boolean))])
    .pipe(z.array(z.string().max(64)).min(1).max(100)),
});
export type QuotaSummariesQuery = z.output<typeof quotaSummariesQuerySchema>;

export const accountQuotaQuerySchema = z.object({ modelId: z.string().min(1).max(200).optional() });

export const confirmQuotaSchema = z.strictObject({
  definitionId: z.string().min(1).max(64),
  consumed: quotaAmount,
  /** When the figure was read at the supplier. Not in the future. */
  asOf: isoDateTime,
  reason: z.string().trim().min(1).max(500),
});
export type ConfirmQuota = z.infer<typeof confirmQuotaSchema>;

export const quotaSnapshotSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  definitionId: z.string().nullable(),
  supplierKey: z.string().nullable(),
  unit: z.enum(quotaUnits).nullable(),
  modelId: z.string().nullable(),
  shared: z.boolean(),
  usageSource: usageSourceSchema,
  confidence: usageConfidenceSchema,
  /** `null` = not stated. */
  allowance: quotaFigureSchema.nullable(),
  consumed: quotaFigureSchema.nullable(),
  resetsAt: isoDateTime.nullable(),
  reportedAt: isoDateTime,
  receivedAt: isoDateTime,
  outcome: z.enum(['ADOPTED', 'KEPT_HIGHER', 'OUTDATED', 'UNMATCHED', 'EXHAUSTED']),
  operatorUserId: z.string().nullable(),
  reason: z.string().nullable(),
});
export type QuotaSnapshotDto = z.infer<typeof quotaSnapshotSchema>;

export const quotaReconciliationQuerySchema = pageQuerySchema.extend({
  accountId: z.string().min(1).max(64).optional(),
  definitionId: z.string().min(1).max(64).optional(),
});
export type QuotaReconciliationQuery = z.output<typeof quotaReconciliationQuerySchema>;

export const quotaReconciliationSchema = z.object({
  id: z.string(),
  /** With `reservationId`: the amounts of that attempt. Otherwise: of the whole window. */
  kind: z.enum(['SUPPLIER_REPORT', 'MANUAL', 'LATE_SETTLEMENT']),
  definitionId: z.string(),
  accountId: z.string(),
  reservationId: z.string().nullable(),
  previousConsumed: quotaFigureSchema,
  previousUsageSource: usageSourceSchema,
  reportedConsumed: quotaFigureSchema,
  /** reported - previous; signed. */
  difference: z.string().regex(/^-?\d+$/),
  resultingConsumed: quotaFigureSchema,
  adopted: z.boolean(),
  usageSource: usageSourceSchema,
  confidence: usageConfidenceSchema,
  asOf: isoDateTime,
  operatorUserId: z.string().nullable(),
  reason: z.string().nullable(),
  createdAt: isoDateTime,
});
export type QuotaReconciliationDto = z.infer<typeof quotaReconciliationSchema>;

export const supplyHoldQuerySchema = pageQuerySchema.extend({
  includeLifted: z.stringbool().default(false),
});
export type SupplyHoldQuery = z.output<typeof supplyHoldQuerySchema>;

/** An operator's own hold. While it is open no member of the scope serves requests. */
export const createSupplyHoldSchema = z.strictObject({
  scope: z.enum(QUOTA_SCOPES),
  scopeId: z.string().min(1).max(64),
  detail: z.string().trim().min(1).max(500),
});
export type CreateSupplyHold = z.infer<typeof createSupplyHoldSchema>;

export const liftSupplyHoldSchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });
export type LiftSupplyHold = z.infer<typeof liftSupplyHoldSchema>;

export const capacityInvariantSchema = z.object({
  invariant: z.number().int(),
  subject: z.string(),
  expected: z.string(),
  actual: z.string(),
});
export type CapacityInvariantDto = z.infer<typeof capacityInvariantSchema>;

export const capacityReservationQuerySchema = pageQuerySchema.extend({
  state: z.enum(CAPACITY_RESERVATION_STATES).optional(),
  accountId: z.string().min(1).max(64).optional(),
});
export type CapacityReservationQuery = z.output<typeof capacityReservationQuerySchema>;

/** Supplier capacity taken for one attempt. Not customer money. */
export const capacityReservationSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  attempt: z.number().int(),
  accountId: z.string(),
  agreementId: z.string(),
  poolId: z.string().nullable(),
  modelId: z.string(),
  workspaceId: z.string(),
  state: z.enum(CAPACITY_RESERVATION_STATES),
  /** Stable code or the caller's note, for the operator. */
  stateReason: z.string().nullable(),
  /** The most the attempt may use. */
  estimate: z.object({
    requests: z.number().int(),
    inputTokens: z.number().int(),
    maxOutputTokens: z.number().int(),
    images: z.number().int().optional(),
    audioMs: z.number().int().optional(),
    videoMs: z.number().int().optional(),
  }),
  /** `null` while nothing has been counted. */
  usageSource: usageSourceSchema.nullable(),
  confidence: usageConfidenceSchema.nullable(),
  createdAt: isoDateTime,
  /** `null` = nothing was sent to the supplier. */
  dispatchedAt: isoDateTime.nullable(),
  expiresAt: isoDateTime,
  closedAt: isoDateTime.nullable(),
  /** Action: 'resolve'. */
  allowedActions: z.array(allowedActionSchema),
});
export type CapacityReservationDto = z.infer<typeof capacityReservationSchema>;

const resolutionReason = z.string().trim().min(1).max(500);
const usedAmount = z.number().int().nonnegative().max(1_000_000_000_000);
export const resolveCapacityReservationSchema = z.discriminatedUnion('outcome', [
  /** The supplier shows that the request never arrived: the estimate is taken back. */
  z.strictObject({ outcome: z.literal('NOT_SENT'), reason: resolutionReason }),
  /** Nothing better will be known. The figure stays an estimate. */
  z.strictObject({ outcome: z.literal('KEEP_ESTIMATE'), reason: resolutionReason }),
  /** Figures read at the supplier. */
  z.strictObject({
    outcome: z.literal('CONFIRM_USAGE'),
    reason: resolutionReason,
    requests: usedAmount.min(1).default(1),
    inputTokens: usedAmount,
    outputTokens: usedAmount,
    images: usedAmount.default(0),
    audioMs: usedAmount.default(0),
    videoMs: usedAmount.default(0),
  }),
]);
export type ResolveCapacityReservation = z.output<typeof resolveCapacityReservationSchema>;

export const SUPPLY_USAGE_GROUPS = [
  'account',
  'pool',
  'group',
  'agreement',
  'supplier',
  'model',
] as const;
export const supplyUsageQuerySchema = z.object({
  /** Inclusive. */
  from: isoDateTime,
  /** Exclusive. Default: now. */
  to: isoDateTime.optional(),
  groupBy: z.enum(SUPPLY_USAGE_GROUPS).default('account'),
});
export type SupplyUsageQuery = z.output<typeof supplyUsageQuerySchema>;

const supplyUsageFigures = {
  /** Attempts that reached the supplier. */
  requests: quotaFigureSchema,
  /** Cached input included. */
  inputTokens: quotaFigureSchema,
  outputTokens: quotaFigureSchema,
  /** Attempts nobody counted: the most each of them may have used is in the figures. */
  unknownUsageAttempts: quotaFigureSchema,
  /** The weakest source of any part. */
  usageSource: usageSourceSchema,
  confidence: usageConfidenceSchema,
};
/** Counted by the capacity engine, by the time an attempt was settled. Not billing. */
export const supplyUsageSchema = z.object({
  from: isoDateTime,
  to: isoDateTime,
  /** Distance of the points of `series`. */
  stepSeconds: z.number().int(),
  totals: z.object(supplyUsageFigures),
  rows: z.array(
    z.object({
      /** `null`: usage outside every pool or group. */
      key: z.string().nullable(),
      /** Accounts and suppliers only; `null` when unknown. */
      label: z.string().nullable(),
      ...supplyUsageFigures,
    }),
  ),
  series: z.array(
    z.object({ at: isoDateTime, requests: quotaFigureSchema, tokens: quotaFigureSchema }),
  ),
});
export type SupplyUsageDto = z.infer<typeof supplyUsageSchema>;

// ---------- NOVA: routing ----------
//
// Paths are relative to /api/admin/supply. Everything here is read-only except where a verb says so.
//
//   GET    routing/policies?scope&scopeId&status   page of RoutingPolicyDto, newest first
//   POST   routing/policies            createRoutingPolicySchema -> RoutingPolicyDto (DRAFT)
//   GET    routing/policies/:id        -> RoutingPolicyDto
//   PATCH  routing/policies/:id        updateRoutingPolicySchema -> RoutingPolicyDto (drafts only)
//   POST   routing/policies/:id/preview    previewRoutingPolicySchema -> RoutingPreviewDto
//   POST   routing/policies/:id/activate   -> RoutingPolicyDto (replaces the active version)
//   POST   routing/policies/:id/discard    -> RoutingPolicyDto (drafts only)
//          A policy belongs to a pool (scope POOL: strategy between its accounts) or to a model
//          (scope MODEL: hybrid policy between supply types). To go back, create a draft with the
//          older content. Without an active policy: ROUND_ROBIN and SUBSCRIPTION_PREFERRED.
//   POST   routing/simulate            simulateRoutingSchema -> RoutingPlanDto. Reserves and sends
//                                      nothing and stores nothing.
//   GET    routing/decisions           routingDecisionQuerySchema; page of RoutingDecisionDto
//   GET    routing/decisions/:requestId   -> RoutingDecisionDto
//   GET    routing/distribution        routingDistributionQuerySchema -> RoutingDistributionDto
//   GET    incidents                   supplyIncidentQuerySchema; page of SupplyIncidentDto
//   GET    incidents/:id               -> SupplyIncidentDto
//   POST   incidents/:id/acknowledge   -> SupplyIncidentDto
//   POST   incidents/:id/resolve       resolveSupplyIncidentSchema -> SupplyIncidentDto. Never lifts
//                                      a hold and never reactivates an account.
//   GET    health?poolId&providerId    -> SupplySourceHealthDto[]
//
// Refusals: 409 SUPPLY_ACTION_REFUSED with details { action, reason: ReasonCode }:
//   POLICY_STATUS {status}, STRATEGY_NOT_PERMITTED {strategy, agreements}, POOL_NOT_AVAILABLE
//   (gone or archived), POOL_SERVES_NO_MODEL (preview without a model), INCIDENT_STATUS {status}. 404 for an unknown model or pool. The codes are
//   listed in ROUTING_REFUSAL_CODES.

import { AGREEMENT_CLAUSES, HYBRID_POLICIES, SUPPLY_FAILURE_CLASSES } from '../supply.ts';
import { SUPPLY_REJECTION_REASONS, SUPPLY_SURFACES, SUPPLY_TYPES } from '../supply.ts';

/** Every `reason.code` of the refusals of routing policies and incidents. */
export const ROUTING_REFUSAL_CODES = [
  'POLICY_STATUS',
  'STRATEGY_NOT_PERMITTED',
  'POOL_NOT_AVAILABLE',
  'POOL_SERVES_NO_MODEL',
  'INCIDENT_STATUS',
] as const;
export type RoutingRefusalCode = (typeof ROUTING_REFUSAL_CODES)[number];

/** Why a source was not used. `SupplyRejectionReason` plus the reasons of every route. */
export const ROUTE_REFUSAL_REASONS = [
  ...SUPPLY_REJECTION_REASONS,
  'disabled',
  'unhealthy',
  'no_adapter',
  'capability',
  'context_window',
  'margin',
  'cost_unknown',
  'not_configured',
  /** Usable, but the model's policy does not let this supply type stand in for the other. */
  'policy_excluded',
  // Found out while the request ran:
  'paused',
  'busy',
  'scope_refused',
  'reservation_expired',
] as const;
export type RouteRefusalReason = (typeof ROUTE_REFUSAL_REASONS)[number];
/** The agreement clause behind the refusal; `routing_strategy`: the pool's strategy is not permitted. */
export const ROUTE_REFUSAL_CLAUSES = AGREEMENT_CLAUSES;

export const compositeWeightsSchema = z
  .strictObject({
    capacity: z.number().int().min(0).max(100),
    cost: z.number().int().min(0).max(100),
    reliability: z.number().int().min(0).max(100),
    latency: z.number().int().min(0).max(100),
    expiry: z.number().int().min(0).max(100),
  })
  .refine((w) => w.capacity + w.cost + w.reliability + w.latency + w.expiry > 0, {
    message: 'at least one weight must be above 0',
    path: ['capacity'],
  });

/** Absent = not limited. */
export const routingConstraintsSchema = z.strictObject({
  /** Share of the customer's price that must remain, on top of the platform's margin guard. */
  minMarginBps: z.number().int().min(1).max(9_999).optional(),
  /** Of the recent attempts, once there are at least 10. */
  maxErrorRatePct: z.number().int().min(1).max(100).optional(),
  maxLatencyMs: z.number().int().min(1).max(600_000).optional(),
  /** Pools only: share of every quota window that is left unused. */
  capacityReserveBps: z.number().int().min(1).max(9_999).optional(),
});

export const routingPolicyConfigSchema = z.strictObject({
  /** SMART_COMPOSITE and BALANCED only. */
  weights: compositeWeightsSchema.optional(),
  /** Points from 0 to 100 within which sources count as equal. SMART_COMPOSITE and BALANCED only. */
  tolerance: z.number().int().min(0).max(100).optional(),
  constraints: routingConstraintsSchema.optional(),
  /** SUBSCRIPTION_PREFERRED and API_PREFERRED only: whether the other supply type may be used. */
  allowFallback: z.boolean().optional(),
});
export type RoutingPolicyConfig = z.infer<typeof routingPolicyConfigSchema>;

export const ROUTING_POLICY_SCOPES = ['POOL', 'MODEL'] as const;
export type RoutingPolicyScope = (typeof ROUTING_POLICY_SCOPES)[number];
export const ROUTING_POLICY_STATUSES = ['DRAFT', 'ACTIVE', 'RETIRED'] as const;

const policyChoice = {
  /** A RoutingStrategy for a pool, a HybridPolicy for a model. */
  strategy: z.enum([...new Set([...ROUTING_STRATEGIES, ...HYBRID_POLICIES])]),
  config: routingPolicyConfigSchema,
};

/** The first thing wrong with a policy, or `null`. Shared by the form and the server. */
export function routingPolicyProblem(
  scope: RoutingPolicyScope,
  strategy: string,
  config: RoutingPolicyConfig,
): { path: string[]; message: string } | null {
  const known: readonly string[] = scope === 'POOL' ? ROUTING_STRATEGIES : HYBRID_POLICIES;
  if (!known.includes(strategy))
    return { path: ['strategy'], message: `not a strategy of a ${scope.toLowerCase()} policy` };
  const scored = strategy === (scope === 'POOL' ? 'SMART_COMPOSITE' : 'BALANCED');
  for (const key of ['weights', 'tolerance'] as const) {
    if (config[key] !== undefined && !scored)
      return { path: ['config', key], message: 'has no effect with this strategy' };
  }
  if (
    config.allowFallback !== undefined &&
    strategy !== 'SUBSCRIPTION_PREFERRED' &&
    strategy !== 'API_PREFERRED'
  )
    return { path: ['config', 'allowFallback'], message: 'has no effect with this strategy' };
  if (scope === 'MODEL' && config.constraints?.capacityReserveBps !== undefined)
    return { path: ['config', 'constraints', 'capacityReserveBps'], message: 'belongs to a pool' };
  return null;
}

export const createRoutingPolicySchema = z
  .strictObject({
    scope: z.enum(ROUTING_POLICY_SCOPES),
    scopeId: z.string().min(1).max(200),
    strategy: policyChoice.strategy,
    config: policyChoice.config.default({}),
    note: z.string().trim().max(500).nullable().default(null),
  })
  .superRefine(({ scope, strategy, config }, ctx) => {
    const problem = routingPolicyProblem(scope, strategy, config);
    if (problem) ctx.addIssue({ code: 'custom', ...problem });
  });
export type CreateRoutingPolicy = z.output<typeof createRoutingPolicySchema>;
export const updateRoutingPolicySchema = z.strictObject({
  strategy: policyChoice.strategy.optional(),
  config: policyChoice.config.optional(),
  note: z.string().trim().max(500).nullable().optional(),
});
export type UpdateRoutingPolicy = z.infer<typeof updateRoutingPolicySchema>;
export const routingPolicyQuerySchema = pageQuerySchema.extend({
  scope: z.enum(ROUTING_POLICY_SCOPES).optional(),
  scopeId: z.string().min(1).max(200).optional(),
  status: z.enum(ROUTING_POLICY_STATUSES).optional(),
});
export type RoutingPolicyQuery = z.output<typeof routingPolicyQuerySchema>;

const namedUserSchema = z.object({ userId: z.string(), name: z.string().nullable() });
export const routingPolicySchema = z.object({
  id: z.string(),
  scope: z.enum(ROUTING_POLICY_SCOPES),
  scopeId: z.string(),
  version: z.number().int().positive(),
  strategy: policyChoice.strategy,
  config: routingPolicyConfigSchema,
  note: z.string().nullable(),
  status: z.enum(ROUTING_POLICY_STATUSES),
  createdBy: namedUserSchema.nullable(),
  createdAt: isoDateTime,
  activatedBy: namedUserSchema.nullable(),
  activatedAt: isoDateTime.nullable(),
  retiredAt: isoDateTime.nullable(),
  /** edit, preview, activate, discard */
  allowedActions: z.array(allowedActionSchema),
});
export type RoutingPolicyDto = z.infer<typeof routingPolicySchema>;

const wholeCount = z.number().int().nonnegative();

/** The request to try out. Token counts, never a prompt. */
export const simulateRoutingSchema = z.strictObject({
  modelId: z.string().min(1).max(200),
  workspaceId: z.string().min(1).max(200),
  surface: z.enum(SUPPLY_SURFACES).default('api'),
  inputTokens: z.number().int().min(0).max(10_000_000).default(1_000),
  maxOutputTokens: z.number().int().min(0).max(1_000_000).default(500),
});
export type SimulateRouting = z.output<typeof simulateRoutingSchema>;

export const routingCandidateSchema = z.object({
  routeId: z.string(),
  providerId: z.string(),
  /** `null` = provider-level supply without accounts. */
  accountId: z.string().nullable(),
  poolId: z.string().nullable(),
  supplyType: z.enum(SUPPLY_TYPES),
  /** Whether it was usable when the order was made. */
  eligible: z.boolean(),
  reason: z.enum(ROUTE_REFUSAL_REASONS).nullable(),
  clause: z.enum(ROUTE_REFUSAL_CLAUSES).nullable(),
  /** Place in the order, 1 = first; `null` when not eligible. */
  rank: z.number().int().positive().nullable(),
  /** SMART_COMPOSITE and BALANCED: 0 (best) to 100 (worst). */
  score: z.number().nullable(),
  /** Why it was passed over while the request ran, after having been eligible. */
  skipped: z.enum(ROUTE_REFUSAL_REASONS).nullable(),
});
export type RoutingCandidateDto = z.infer<typeof routingCandidateSchema>;

export const appliedPolicySchema = z.object({
  /** `null` = the default, because no policy is active. */
  policyId: z.string().nullable(),
  version: z.number().int().positive().nullable(),
  strategy: z.string(),
});
export type AppliedPolicyDto = z.infer<typeof appliedPolicySchema>;
export const appliedPoolPolicySchema = appliedPolicySchema.extend({ poolId: z.string() });
export type AppliedPoolPolicyDto = z.infer<typeof appliedPoolPolicySchema>;

/** What the measuring strategies saw. `null` = not known, or not read because nothing needs it. */
export const simulatedCandidateSchema = routingCandidateSchema.extend({
  providerName: z.string().nullable(),
  accountName: z.string().nullable(),
  utilizationBps: wholeCount.nullable(),
  /** Requests of this size that still fit the tightest quota window. */
  remainingRequests: wholeCount.nullable(),
  inFlight: wholeCount,
  latencyMs: wholeCount.nullable(),
  recentAttempts: wholeCount,
  recentFailures: wholeCount,
  termEndsAt: isoDateTime.nullable(),
  /** Supply that only exists for demonstration and tests. */
  synthetic: z.boolean(),
});
export const predictedShareSchema = z.object({
  poolId: z.string(),
  accountId: z.string(),
  requests: wholeCount,
});
export const routingPlanSchema = z.object({
  modelPolicy: appliedPolicySchema,
  poolPolicies: z.array(appliedPoolPolicySchema),
  /** In the order they would be tried, the ineligible ones last. */
  candidates: z.array(simulatedCandidateSchema),
  /**
   * How the next 100 such requests would spread over the accounts of each pool if every one of
   * them went to that pool. A prediction from the current measurements, not a promise.
   */
  distribution: z.array(predictedShareSchema),
  /** `unknown`: the model has no customer price for this workspace, so margins were not checked. */
  marginGuard: z.enum(['applied', 'unknown']),
  /** true when at least one source would take the request now. */
  routable: z.boolean(),
});
export type RoutingPlanDto = z.infer<typeof routingPlanSchema>;

/**
 * For a pool policy the model is one the pool serves, by default the first by ID; for a model policy
 * it is that model.
 */
export const previewRoutingPolicySchema = simulateRoutingSchema.partial({ modelId: true });
export type PreviewRoutingPolicy = z.output<typeof previewRoutingPolicySchema>;
export const routingPreviewSchema = z.object({
  /** The model it was tried with: the requested one, or for a pool the first one it serves. */
  modelId: z.string(),
  current: routingPlanSchema,
  proposed: routingPlanSchema,
  /** Present when the draft cannot be activated as it is. */
  blockedBy: reasonCodeSchema.nullable(),
});
export type RoutingPreviewDto = z.infer<typeof routingPreviewSchema>;

export const ROUTING_OUTCOMES = ['SERVED', 'FAILED', 'NO_ROUTE'] as const;
export const routingDecisionQuerySchema = pageQuerySchema.extend({
  modelId: z.string().min(1).max(200).optional(),
  workspaceId: z.string().min(1).max(200).optional(),
  accountId: z.string().min(1).max(200).optional(),
  outcome: z.enum(ROUTING_OUTCOMES).optional(),
});
export type RoutingDecisionQuery = z.output<typeof routingDecisionQuerySchema>;
export const routingDecisionSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  workspaceId: z.string(),
  modelId: z.string(),
  surface: z.string(),
  outcome: z.enum(ROUTING_OUTCOMES),
  modelPolicy: appliedPolicySchema,
  poolPolicies: z.array(appliedPoolPolicySchema),
  candidates: z.array(routingCandidateSchema),
  /** Further candidates that were not stored. */
  omitted: wholeCount,
  chosen: z
    .object({
      routeId: z.string(),
      accountId: z.string().nullable(),
      poolId: z.string().nullable(),
    })
    .nullable(),
  attempts: wholeCount,
  failovers: wholeCount,
  createdAt: isoDateTime,
});
export type RoutingDecisionDto = z.infer<typeof routingDecisionSchema>;

export const routingDistributionQuerySchema = z.object({
  hours: z.coerce.number().int().min(1).max(720).default(24),
  modelId: z.string().min(1).max(200).optional(),
  poolId: z.string().min(1).max(200).optional(),
});
export type RoutingDistributionQuery = z.output<typeof routingDistributionQuerySchema>;
export const routingDistributionSchema = z.object({
  from: isoDateTime,
  to: isoDateTime,
  /** Requests by outcome. With `poolId`: those that ended in this pool. */
  requests: z.object({
    served: wholeCount,
    failed: wholeCount,
    noRoute: wholeCount,
    withFailover: wholeCount,
  }),
  rows: z.array(
    z.object({
      routeId: z.string(),
      providerId: z.string(),
      accountId: z.string().nullable(),
      poolId: z.string().nullable(),
      attempts: wholeCount,
      successes: wholeCount,
      failures: wholeCount,
      /** Share of all successful attempts in basis points; `null` without any. */
      shareBps: wholeCount.nullable(),
      averageLatencyMs: wholeCount.nullable(),
      averageFirstContentMs: wholeCount.nullable(),
    }),
  ),
  /** How often a source was refused or passed over, by reason. */
  refusals: z.array(z.object({ reason: z.enum(ROUTE_REFUSAL_REASONS), count: wholeCount })),
});
export type RoutingDistributionDto = z.infer<typeof routingDistributionSchema>;

export const SUPPLY_INCIDENT_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const;
/** Codes the platform opens incidents with; translated by the web app. */
export const SUPPLY_INCIDENT_CODES = [
  'authentication_failed',
  'policy_restriction',
  'subscription_expired',
  'invalid_configuration',
  'unsupported_model',
  'credential_unreadable',
  'health_check_failed',
] as const;
export const supplyIncidentQuerySchema = pageQuerySchema.extend({
  /** `UNRESOLVED` = open or acknowledged. */
  status: z.enum([...SUPPLY_INCIDENT_STATUSES, 'UNRESOLVED']).optional(),
  accountId: z.string().min(1).max(200).optional(),
  failureClass: z.enum(SUPPLY_FAILURE_CLASSES).optional(),
});
export type SupplyIncidentQuery = z.output<typeof supplyIncidentQuerySchema>;
export const resolveSupplyIncidentSchema = z.strictObject({
  resolution: z.string().trim().min(3).max(500),
});
export type ResolveSupplyIncident = z.infer<typeof resolveSupplyIncidentSchema>;
export const supplyIncidentSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  accountName: z.string().nullable(),
  agreementId: z.string().nullable(),
  providerId: z.string().nullable(),
  /** Set: the account is not used for this model until the incident is resolved. */
  modelId: z.string().nullable(),
  failureClass: z.enum(SUPPLY_FAILURE_CLASSES),
  /** One of SUPPLY_INCIDENT_CODES, or a code of another area. */
  code: z.string(),
  detail: z.string(),
  requestId: z.string().nullable(),
  status: z.enum(SUPPLY_INCIDENT_STATUSES),
  occurrences: z.number().int().positive(),
  openedAt: isoDateTime,
  lastSeenAt: isoDateTime,
  acknowledgedAt: isoDateTime.nullable(),
  acknowledgedBy: namedUserSchema.nullable(),
  resolvedAt: isoDateTime.nullable(),
  resolvedBy: namedUserSchema.nullable(),
  resolution: z.string().nullable(),
  /**
   * Holds still in force that this account's failures caused; lifted in the capacity section.
   * `null` = the capacity engine could not be asked.
   */
  openHoldIds: z.array(z.string()).nullable(),
  /** acknowledge, resolve */
  allowedActions: z.array(allowedActionSchema),
});
export type SupplyIncidentDto = z.infer<typeof supplyIncidentSchema>;

export const supplySourceHealthQuerySchema = z.object({
  poolId: z.string().min(1).max(200).optional(),
  providerId: z.string().min(1).max(200).optional(),
});
export type SupplySourceHealthQuery = z.infer<typeof supplySourceHealthQuerySchema>;
export const supplySourceHealthSchema = z.object({
  accountId: z.string(),
  accountName: z.string(),
  providerId: z.string(),
  state: z.enum(SUPPLY_ACCOUNT_STATES),
  /** Supply that only exists for demonstration and tests. */
  synthetic: z.boolean(),
  /** open = no request is sent; the worst of the account's routes. */
  breaker: z.enum(['closed', 'open', 'half_open']),
  pausedUntil: isoDateTime.nullable(),
  /** Free connection check; `null` = never made, or the supplier has none. */
  check: z
    .object({
      ok: z.boolean(),
      checkedAt: isoDateTime,
      latencyMs: wholeCount,
      failureClass: z.enum(SUPPLY_FAILURE_CLASSES).nullable(),
      lastSuccessAt: isoDateTime.nullable(),
    })
    .nullable(),
  /** From an accepted check or answer after the last refused key; `unknown` without either. */
  authentication: z.enum(['valid', 'failed', 'unknown']),
  /** Attempts of the last hour, without those the customer aborted. */
  attempts: wholeCount,
  failures: wholeCount,
  /** `null` without attempts. */
  errorRateBps: wholeCount.nullable(),
  averageLatencyMs: wholeCount.nullable(),
  averageFirstContentMs: wholeCount.nullable(),
  /** Within the last 24 hours. */
  lastSuccessAt: isoDateTime.nullable(),
  lastFailureAt: isoDateTime.nullable(),
  lastFailureClass: z.enum(SUPPLY_FAILURE_CLASSES).nullable(),
  /** From the capacity engine; `null` = it could not be asked. */
  capacity: z
    .object({
      admits: z.boolean(),
      reason: z.enum(SUPPLY_REJECTION_REASONS).nullable(),
      inFlight: wholeCount,
      maxConcurrency: wholeCount.nullable(),
      utilizationBps: wholeCount.nullable(),
      /** Latest synchronization with the supplier among its quota windows. */
      lastSyncAt: isoDateTime.nullable(),
      confidence: usageConfidenceSchema,
      holds: wholeCount,
    })
    .nullable(),
  agreement: z
    .object({
      id: z.string(),
      status: z.enum(AGREEMENT_STATUSES),
      validTo: isoDateTime.nullable(),
      /** Approved and within its dates now. */
      valid: z.boolean(),
    })
    .nullable(),
  termEndsAt: isoDateTime.nullable(),
  openIncidents: wholeCount,
});
export type SupplySourceHealthDto = z.infer<typeof supplySourceHealthSchema>;

// ---------- TERRA: economics ----------

// Paths below /api/admin/supply:
//   GET    expenses?accountId&termId&agreementId&kind&from&to&search   page of SupplyExpenseDto
//          Newest recorded first; from (inclusive) and to (exclusive) filter by `paidAt`.
//   POST   expenses                  recordSupplyExpenseSchema -> SupplyExpenseDto
//          Repeating the same request with the same idempotencyKey returns the recorded entry.
//   POST   expenses/:id/reverse      reverseSupplyExpenseSchema -> SupplyExpenseDto (the reversal)
//   GET    cost-rates?accountId&modelId&current   page of SupplyCostRateDto, newest first
//   POST   cost-rates                createSupplyCostRateSchema -> SupplyCostRateDto[] (one version)
//   GET    accounts/:id/economics?termId&asOf&targetMarginBps   -> SupplyAccountEconomicsDto
//   GET    accounts/:id/allocations?period=YYYY-MM   -> SupplyPeriodAllocationDto (default: this month)
//          Fixed cost of a UTC month split over models and customers. PROVISIONAL until a job closes it.
//   GET    economics/summary?groupBy&from&to         -> SupplyEconomicsSummaryDto (default: this month)
//   GET    economics/reconciliation  -> SupplyReconciliationDto (zero differences is the invariant)
//   GET    overview                  -> SupplyOverviewDto
//   GET    margin/breaches?accountId&modelId         -> SupplyMarginBreachesDto
//          Sources whose cost is above what a price list allows. The router refuses them for it.
//   GET    procurement/plan?horizonDays&reserveBps   -> SupplyProcurementPlanDto
//          Advice only: nothing is bought or renewed.
//
// Nothing is ever edited: a wrong expense is reversed and recorded again; a cost rate is replaced
// by a new version, and requests already served keep the version they were served with.
// Codes: 404 NOT_FOUND; 400 VALIDATION_ERROR { field }, UNKNOWN_REFERENCE { field },
//   ALLOWANCE_UNIT_NEEDS_RATES, TERM_HAS_NO_COST; 409 IDEMPOTENCY_KEY_REUSED, SUPPLY_ACTION_REFUSED
//   { action, reason } with the reasons ALREADY_REVERSED and IS_REVERSAL.
import { EXPENSE_RECOGNITION_METHODS, QUOTA_UNITS, SUPPLY_EXPENSE_KINDS } from '../supply.ts';
import { priceListDtoSchema, priceListInputSchema } from './billing.ts';
import { nonNegativeMoneyStringSchema, wholeAmountStringSchema } from '../money.ts';

export const supplyExpenseKindSchema = z.enum(SUPPLY_EXPENSE_KINDS);
export const expenseRecognitionSchema = z.enum(EXPENSE_RECOGNITION_METHODS);

export const supplyExpenseQuerySchema = pageQuerySchema.extend({
  accountId: supplyId.optional(),
  termId: supplyId.optional(),
  agreementId: supplyId.optional(),
  kind: supplyExpenseKindSchema.optional(),
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  /** Part of the reference or the note. */
  search: z.string().trim().min(1).max(200).optional(),
});
export type SupplyExpenseQuery = z.infer<typeof supplyExpenseQuerySchema>;

/** An expense, refund or supplier credit after the purchase. The purchase comes with the term. */
export const recordSupplyExpenseSchema = z
  .strictObject({
    kind: supplyExpenseKindSchema,
    /** Without a sign: REFUND and SUPPLIER_CREDIT are recorded as negative by the server. */
    amount: supplyAmountSchema.refine((value) => /[1-9]/.test(value), 'must be greater than zero'),
    currency: supplyCurrencySchema,
    /** USD per one unit of `currency` when paid. Required unless the currency is USD. */
    rateToUsd: supplyRateSchema.optional(),
    /** When cash moved; not in the future. */
    paidAt: isoDateTime,
    /** At least one of `accountId` and `agreementId`. An agreement expense is in no account's result. */
    accountId: supplyId.optional(),
    agreementId: supplyId.optional(),
    /** A term of `accountId`. Its service period is the default for the two dates below. */
    termId: supplyId.optional(),
    servicePeriodStart: isoDateTime.optional(),
    servicePeriodEnd: isoDateTime.optional(),
    /** Straight-line needs a service period. */
    recognition: expenseRecognitionSchema,
    idempotencyKey: z.string().trim().min(8).max(200),
    reference: supplyText(200),
    note: supplyText(1000),
  })
  .refine((body) => (body.currency === 'USD') === (body.rateToUsd === undefined), {
    path: ['rateToUsd'],
    message: 'required for a currency other than USD, and only then',
  })
  .refine((body) => body.accountId !== undefined || body.agreementId !== undefined, {
    path: ['accountId'],
    message: 'an account or an agreement is required',
  })
  .refine((body) => body.termId === undefined || body.accountId !== undefined, {
    path: ['accountId'],
    message: 'required with a term',
  })
  .refine(
    (body) => (body.servicePeriodStart === undefined) === (body.servicePeriodEnd === undefined),
    {
      path: ['servicePeriodEnd'],
      message: 'start and end belong together',
    },
  );
export type RecordSupplyExpense = z.infer<typeof recordSupplyExpenseSchema>;

export const reverseSupplyExpenseSchema = supplyReasonSchema;
export type ReverseSupplyExpense = z.infer<typeof reverseSupplyExpenseSchema>;

export const supplyExpenseSchema = z.object({
  id: z.string(),
  kind: supplyExpenseKindSchema,
  /** Signed decimal in `currency`, as paid. */
  originalAmount: z.string(),
  currency: z.string(),
  /** `null` = the currency is USD. */
  rateToUsd: z.string().nullable(),
  /** USD at the rate of that time. Never recomputed. Negative for refunds, credits and reversals. */
  amount: moneyStringSchema,
  paidAt: z.string(),
  accountId: z.string().nullable(),
  /** `null` when there is no account or its name is not available. */
  accountName: z.string().nullable(),
  termId: z.string().nullable(),
  agreementId: z.string().nullable(),
  servicePeriodStart: z.string().nullable(),
  servicePeriodEnd: z.string().nullable(),
  recognition: expenseRecognitionSchema,
  /** Part of `amount` recognized as an expense by now. */
  recognizedToDate: moneyStringSchema,
  reference: z.string().nullable(),
  note: z.string().nullable(),
  /** The entry this one cancels. */
  reversalOfId: z.string().nullable(),
  /** The entry that cancels this one. */
  reversedById: z.string().nullable(),
  recordedByUserId: z.string(),
  recordedAt: z.string(),
  /** Action: 'reverse'. */
  allowedActions: z.array(allowedActionSchema),
});
export type SupplyExpenseDto = z.infer<typeof supplyExpenseSchema>;

export const supplyCostRateQuerySchema = pageQuerySchema.extend({
  accountId: supplyId.optional(),
  /** Also returns the default rows (`modelId: null`), which apply to every model not listed. */
  modelId: supplyId.optional(),
  /** Only the versions in force now, one per account. */
  current: z.literal('true').optional(),
});
export type SupplyCostRateQuery = z.infer<typeof supplyCostRateQuerySchema>;

/**
 * Publishes the complete rate card of an account: it replaces every earlier rate from `validFrom`
 * on. The rate is computed from the recorded landed cost of the term, never typed, except where a
 * model states its own.
 */
/**
 * `modelId` of the row of a rate version that stands for "no rate follows from the cost of the
 * term": every model without a stated rate beside it answers cost_unknown. Never a model, never a
 * zero price (0.2.12).
 */
export const SUPPLY_NO_RATE_MODEL_ID = '(no rate)';

export const createSupplyCostRateSchema = z
  .strictObject({
    accountId: supplyId,
    /** The term this rate is computed from and belongs to: the running one, or one that begins later. */
    termId: supplyId,
    /** Units the supplier allows over the whole term. */
    allowance: wholeAmountStringSchema
      .max(18)
      .refine((value) => /[1-9]/.test(value), 'must be greater than zero'),
    /** CREDITS, INFERENCE_UNITS and CUSTOM say nothing about usage: every model needs `unitCosts`. */
    allowanceUnit: z.enum(QUOTA_UNITS),
    targetUtilizationBps: z.number().int().min(1).max(10_000),
    /** Fees per use on top of the fixed price. Omitted = none. */
    incrementalUnitCosts: priceListInputSchema.optional(),
    /** The computed rate applies to every model unless this is false; then only to those listed. */
    allModels: z.boolean().default(true),
    models: z
      .array(
        z.strictObject({
          modelId: supplyId.refine((id) => id !== SUPPLY_NO_RATE_MODEL_ID, 'is not a model'),
          /** Omitted = the computed rate. */
          unitCosts: priceListInputSchema.optional(),
          /** Omitted = the fees above. */
          incrementalUnitCosts: priceListInputSchema.optional(),
        }),
      )
      .max(500)
      .default([]),
    /**
     * Default: the start of the term, or now when it has begun. Neither in the past (no served
     * request changes its rate) nor before the term. A rate ends when the version of the next term
     * begins, so a correction for that term must name it in `termId`. Refused when another term with
     * a recorded cost covers that moment (`details.termId`, `details.termStartsAt`). During a term
     * without a cost, a rate for a term that is over is allowed: the only way to state one then.
     */
    validFrom: isoDateTime.optional(),
    note: supplyText(1000),
  })
  .refine((body) => body.allModels || body.models.length > 0, {
    path: ['models'],
    message: 'at least one model is required',
  })
  .refine((body) => new Set(body.models.map((m) => m.modelId)).size === body.models.length, {
    path: ['models'],
    message: 'a model is listed twice',
  });
export type CreateSupplyCostRate = z.infer<typeof createSupplyCostRateSchema>;

export const supplyCostRateSchema = z.object({
  id: z.string(),
  /** Rows with the same version were published together. */
  versionId: z.string(),
  accountId: z.string(),
  /**
   * `null` = every model without a row of its own in this version. `SUPPLY_NO_RATE_MODEL_ID` = no rate
   * follows from the cost of this term; its zeros mean nothing. Only stated rates may stand beside it.
   */
  modelId: z.string().nullable(),
  /** Planning rate, USD per 1M tokens (or per image, second, request). Not an expense. */
  unitCosts: priceListDtoSchema,
  /** Fees the supplier charges per use. */
  incrementalUnitCosts: priceListDtoSchema,
  /** The planning rate was stated by an operator instead of computed. */
  overridden: z.boolean(),
  inputs: z.object({
    termId: z.string(),
    landedCost: nonNegativeMoneyStringSchema,
    allowance: wholeAmountStringSchema,
    allowanceUnit: z.enum(QUOTA_UNITS),
    targetUtilizationBps: z.number().int(),
  }),
  validFrom: z.string(),
  /** In force now. */
  current: z.boolean(),
  note: z.string().nullable(),
  createdByUserId: z.string(),
  createdAt: z.string(),
});
export type SupplyCostRateDto = z.infer<typeof supplyCostRateSchema>;

export const supplyAccountEconomicsQuerySchema = z.object({
  /** One term: its expenses, and the usage within its service period. Omitted = everything. */
  termId: supplyId.optional(),
  /** Now by default; not in the future, because a forecast is not a result. */
  asOf: isoDateTime.optional(),
  /** For `targets`. Default: the platform's target margin. */
  targetMarginBps: z.coerce.number().int().min(0).max(9_999).optional(),
});
export type SupplyAccountEconomicsQuery = z.infer<typeof supplyAccountEconomicsQuerySchema>;

/**
 * FULL = after the fixed cost of the capacity and the usage fees.
 * BEFORE_UNUSED_CAPACITY_COST = a model carries only the part it used; the rest is a row of its own.
 */
export const supplyProfitBasisSchema = z.enum(['FULL', 'BEFORE_UNUSED_CAPACITY_COST']);
export type SupplyProfitBasis = z.infer<typeof supplyProfitBasisSchema>;
/** How sure a consumption figure of MuxAI's own metering is. */
const usageCertainty = {
  /** ESTIMATED when part of the usage is an estimate. */
  usageSource: z.enum(USAGE_SOURCES),
  /** LOW while any usage is estimated or unknown. */
  confidence: z.enum(USAGE_CONFIDENCE),
  /**
   * Attempts that reached the supplier and whose usage nobody counted, as in the usage report:
   * without a usable figure in billing, recorded by the capacity engine only, or held there at the
   * most they may have used. Consumption has at most what was delivered of them.
   */
  unknownUsageAttempts: z.number().int(),
};

/**
 * Why these figures and the usage report of the capacity engine may differ, over the same range.
 * An attempt can be in several counts. All zero = both count the same attempts.
 */
export const supplyCapacityComparisonSchema = z.object({
  /**
   * Counted by the engine, without a usage record: the process stopped before billing heard of the
   * request. Part of `unknownUsageAttempts`. Nothing was charged for them.
   */
  unrecordedAttempts: z.number().int(),
  /** Their tokens as the engine measured or estimated them; upper bounds excluded. */
  unrecordedTokens: wholeAmountStringSchema,
  /**
   * Attempts nobody counted: the engine holds the most they may have used, economics what was
   * delivered or nothing. Part of `unknownUsageAttempts`.
   */
  upperBoundAttempts: z.number().int(),
  /** Requests whose customer credit is still held: an operator may yet charge them. */
  parkedHolds: z.number().int(),
  /** Attempts whose usage an operator decided in the engine; billing does not follow. */
  operatorCorrections: z.number().int(),
  /** Attempts that one side counted inside the range and the other outside it. */
  acrossRangeEdge: z.number().int(),
});
export type SupplyCapacityComparisonDto = z.infer<typeof supplyCapacityComparisonSchema>;

export const supplyCapacityFigureSchema = z.object({
  definitionId: z.string(),
  unit: z.enum(QUOTA_UNITS),
  allowance: wholeAmountStringSchema,
  consumed: wholeAmountStringSchema,
  reserved: wholeAmountStringSchema,
  remaining: wholeAmountStringSchema,
  utilizationBps: z.number().int(),
  resetsAt: isoDateTime.nullable(),
  usageSource: z.enum(USAGE_SOURCES),
  confidence: z.enum(USAGE_CONFIDENCE),
  stale: z.boolean(),
});
export type SupplyCapacityFigureDto = z.infer<typeof supplyCapacityFigureSchema>;

export const supplyAccountEconomicsSchema = z.object({
  accountId: z.string(),
  accountName: z.string().nullable(),
  termId: z.string().nullable(),
  asOf: z.string(),
  /** Recorded results up to `asOf`. */
  actual: z.object({
    /** Purchases and renewals. `null` = no term is recorded for the account: the cost is unknown. */
    purchaseCost: moneyStringSchema.nullable(),
    /** Purchases, taxes, verification and fees, less refunds and supplier credits. `null` as above. */
    landedCost: moneyStringSchema.nullable(),
    /** Part of `landedCost` recognized as an expense by `asOf`. */
    recognizedExpense: moneyStringSchema,
    /** Per-use fees: invoiced ones and those metered on each request. */
    incrementalExpense: moneyStringSchema,
    /** Paid credit collected for requests this account served, net of refunds. */
    attributedNetRevenue: moneyStringSchema,
    /** Promotional credit used on it, net of refunds. Not revenue. */
    promoUsage: moneyStringSchema,
    /** Requests of customer subscriptions at customer prices. Information only, not revenue. */
    subscriptionUsageValue: moneyStringSchema,
    /** Revenue - recognized - incremental. An upper bound while `pendingCostRecords` is not 0. */
    grossProfit: moneyStringSchema,
    grossProfitBasis: supplyProfitBasisSchema,
    /** `null` without revenue, and while `pendingCostRecords` is not 0. Rounded half up. */
    grossMarginBps: z.number().int().nullable(),
    /** Gross profit / landed cost; `null` without a cost, and while a cost is pending. */
    returnOnCostBps: z.number().int().nullable(),
    /** Requests whose usage fee on this account is still unknown. */
    pendingCostRecords: z.number().int(),
    /** Input, cache and output tokens the account processed, failed attempts included. */
    consumedTokens: wholeAmountStringSchema,
    ...usageCertainty,
    /** Recognized expense per 1M consumed tokens; `null` without tokens or without a term. */
    costPerMillionTokens: moneyStringSchema.nullable(),
    /** Attributed net revenue per 1M consumed tokens; `null` without tokens. */
    revenuePerMillionTokens: moneyStringSchema.nullable(),
  }),
  /** The API always sends it. */
  capacityComparison: supplyCapacityComparisonSchema.optional(),
  /** Net revenue the recorded cost asks for. Not a forecast of what will come in. */
  targets: z.object({
    /** Total landed cost; `null` when it is unknown. */
    breakEvenRevenue: moneyStringSchema.nullable(),
    targetMarginBps: z.number().int(),
    /** `null` when refunds exceed the cost, or when it is unknown. */
    targetRevenue: moneyStringSchema.nullable(),
  }),
  /** Use of the term's allowance, from MuxAI's own metering. `null` without a term or rate card. */
  utilization: z
    .object({
      termId: z.string(),
      unit: z.enum(QUOTA_UNITS),
      allowance: wholeAmountStringSchema,
      /** The next three are `null` when this unit cannot be measured from usage. */
      consumed: wholeAmountStringSchema.nullable(),
      remaining: wholeAmountStringSchema.nullable(),
      utilizationBps: z.number().int().nullable(),
      usageSource: z.enum(USAGE_SOURCES),
      confidence: z.enum(USAGE_CONFIDENCE),
    })
    .nullable(),
  /** Quota windows of the capacity engine now. `null` for a past `asOf`, or without an answer. */
  capacity: z
    .object({
      admits: z.boolean(),
      confidence: z.enum(USAGE_CONFIDENCE),
      /** The window with the least headroom; `null` when no quota is defined. */
      governing: supplyCapacityFigureSchema.nullable(),
    })
    .nullable(),
  /** Estimates at the pace of the trailing days. `null` when nothing can be said yet. */
  forecast: z
    .object({
      basis: z.literal('TRAILING_DAILY_AVERAGE'),
      termId: z.string(),
      termEndsAt: isoDateTime,
      observedFrom: isoDateTime,
      daysRemaining: z.number().int(),
      averageDailyTokens: wholeAmountStringSchema,
      /** Allowance left over at the end of the term, in the unit of `utilization`. */
      estimatedUnusedUnits: wholeAmountStringSchema.nullable(),
      estimatedUnusedBps: z.number().int().nullable(),
      projectedRevenue: moneyStringSchema,
      projectedGrossProfit: moneyStringSchema,
      grossProfitBasis: supplyProfitBasisSchema,
      projectedGrossMarginBps: z.number().int().nullable(),
    })
    .nullable(),
  /** Why `forecast` is `null`. */
  forecastUnavailable: z.enum(['NO_CURRENT_TERM', 'NOT_ENOUGH_DATA']).nullable(),
  /** Planning figures. Never part of an expense or of the profit above. */
  planning: z.object({
    /** Served usage at the planning rate. */
    allocatedCost: nonNegativeMoneyStringSchema,
    /** Attempts without such a figure: no planning rate, or unknown usage. */
    unallocatedAttempts: z.number().int(),
  }),
});
export type SupplyAccountEconomicsDto = z.infer<typeof supplyAccountEconomicsSchema>;

export const SUPPLY_RECONCILIATION_CHECKS = [
  'expense_amount',
  'expense_reversal',
  'idempotency_key',
  'term_landed_cost',
  'expense_request_reference',
  'allocated_cost_as_expense',
  'period_allocation',
] as const;
export const supplyReconciliationSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string(),
  differences: z.array(
    z.object({
      check: z.enum(SUPPLY_RECONCILIATION_CHECKS),
      /** Expense, idempotency key, term or usage record. */
      subject: z.string(),
      expected: z.string(),
      actual: z.string(),
    }),
  ),
  /**
   * Not differences. Cost of closed months that was recorded after they were closed: the next open
   * month takes it over. Until that one is closed, figures by date (summary, overview, financial
   * report) and the stored months differ by this amount. The API always sends it.
   */
  lateCosts: z
    .array(
      z.object({
        accountId: z.string(),
        /** End of the last closed month, exclusive. */
        closedUntil: isoDateTime,
        /** Negative when the late entry was a refund or a reversal. */
        amount: moneyStringSchema,
      }),
    )
    .optional(),
});
export type SupplyReconciliationDto = z.infer<typeof supplyReconciliationSchema>;

export const supplyAllocationQuerySchema = z.object({
  /** UTC month; default: the current one. Not in the future. */
  period: z
    .string()
    .regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM')
    .optional(),
});
export type SupplyAllocationQuery = z.infer<typeof supplyAllocationQuerySchema>;

export const supplyPeriodAllocationSchema = z.object({
  accountId: z.string(),
  accountName: z.string().nullable(),
  periodStart: isoDateTime,
  /** Exclusive. */
  periodEnd: isoDateTime,
  /** PROVISIONAL = computed now, up to now; CLOSED = stored and final. */
  state: z.enum(['PROVISIONAL', 'CLOSED']),
  closedAt: isoDateTime.nullable(),
  /**
   * Fixed cost to split. A cost recorded for a month that was closed before belongs to the next
   * open month. Always the sum of the lines and `unusedCapacityCost`.
   */
  recognizedExpense: moneyStringSchema,
  /** Unit of `consumedUnits`. PLANNING_VALUE = nano-USD at the planning rate, for unmeasurable units. */
  unit: z.enum([...QUOTA_UNITS, 'PLANNING_VALUE']),
  lines: z.array(
    z.object({
      modelId: z.string(),
      workspaceId: z.string(),
      consumedUnits: wholeAmountStringSchema,
      allocatedCost: nonNegativeMoneyStringSchema,
      /** Paid credit net of refunds; as it was at the close for a closed month. */
      attributedRevenue: moneyStringSchema,
    }),
  ),
  /** What no usage carries. Never spread over requests. Negative when refunds exceed the cost. */
  unusedCapacityCost: moneyStringSchema,
});
export type SupplyPeriodAllocationDto = z.infer<typeof supplyPeriodAllocationSchema>;

export const SUPPLY_SUMMARY_GROUPS = ['supplier', 'agreement', 'pool', 'account', 'model'] as const;
export const supplyEconomicsSummaryQuerySchema = z
  .object({
    groupBy: z.enum(SUPPLY_SUMMARY_GROUPS).default('supplier'),
    /** Inclusive; default: the start of the current UTC month. */
    from: isoDateTime.optional(),
    /** Exclusive; default: now. Not in the future. */
    to: isoDateTime.optional(),
  })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) < Date.parse(q.to), {
    message: 'from must precede to',
    path: ['from'],
  });
export type SupplyEconomicsSummaryQuery = z.output<typeof supplyEconomicsSummaryQuerySchema>;

const supplyResultFigures = {
  /** Fixed payments made in the range, whatever they pay for. Cash, not expense. */
  procurementPaid: moneyStringSchema,
  /** Fixed cost recognized as an expense in the range. */
  recognizedExpense: moneyStringSchema,
  /** Per-use fees: invoiced ones and those metered on each request. */
  incrementalExpense: moneyStringSchema,
  attributedNetRevenue: moneyStringSchema,
  /** Not revenue. */
  promoUsage: moneyStringSchema,
  /** Information only, not revenue. */
  subscriptionUsageValue: moneyStringSchema,
  /** An upper bound while `pendingCostRecords` is not 0. */
  grossProfit: moneyStringSchema,
  grossProfitBasis: supplyProfitBasisSchema,
  /** `null` without revenue, and while a cost is pending. */
  grossMarginBps: z.number().int().nullable(),
  pendingCostRecords: z.number().int(),
  consumedTokens: wholeAmountStringSchema,
  ...usageCertainty,
  /** `recognizedExpense` per 1M consumed tokens, rounded half up; `null` without tokens. */
  costPerMillionTokens: moneyStringSchema.nullable(),
  /** `attributedNetRevenue` per 1M consumed tokens, rounded half up; `null` without tokens. */
  revenuePerMillionTokens: moneyStringSchema.nullable(),
};
export const supplyEconomicsRowSchema = z.object({
  /**
   * GROUP: `key` names a supplier, agreement, pool, account or model. The other lines keep the total
   * complete without counting anything twice: accounts in no pool or in several, fixed cost no usage
   * carries (by model only), and cost recorded for an agreement or not tied to one row.
   */
  line: z.enum(['GROUP', 'NO_POOL', 'SEVERAL_POOLS', 'UNUSED_CAPACITY', 'NOT_ATTRIBUTED']),
  key: z.string().nullable(),
  /** `null` when no name is available. */
  label: z.string().nullable(),
  ...supplyResultFigures,
});
export type SupplyEconomicsRowDto = z.infer<typeof supplyEconomicsRowSchema>;
export const supplyEconomicsSummarySchema = z.object({
  groupBy: z.enum(SUPPLY_SUMMARY_GROUPS),
  from: isoDateTime,
  to: isoDateTime,
  /** Always the sum of the rows. By model, `pendingCostRecords` may be spread over several rows. */
  totals: z.object({
    ...supplyResultFigures,
    /**
     * Whole cost of what was in service in the range: straight-line entries whose service period
     * overlaps it, and immediate ones paid in it. `recognizedExpense` is the part that falls into the
     * range, so these two do not add up over adjacent ranges. Purchases and renewals only.
     */
    purchaseCost: moneyStringSchema,
    /** The same with taxes, verification and fees, less refunds and credits. */
    landedCost: moneyStringSchema,
  }),
  /** Over all accounts. The API always sends it. */
  capacityComparison: supplyCapacityComparisonSchema.optional(),
  rows: z.array(supplyEconomicsRowSchema),
});
export type SupplyEconomicsSummaryDto = z.infer<typeof supplyEconomicsSummarySchema>;

/** Why the router cannot use an account now, whatever the request. */
export const SUPPLY_NOT_IN_SERVICE_REASONS = [
  'AGREEMENT_NOT_APPROVED',
  'AGREEMENT_SUSPENDED',
  /** Approved, but before its first or after its last day. */
  'AGREEMENT_NOT_VALID_NOW',
  /** Not in a routable state, or DEGRADED and in no active pool that takes degraded accounts. */
  'ACCOUNT_STATE',
  'NO_CURRENT_TERM',
  'ROUTING_OFF',
  /** Open on the account, one of its quota groups or its agreement. */
  'ENFORCEMENT_HOLD',
  /** No enabled place in a pool that is active: no request can reach it (0.2.10). */
  'NO_ACTIVE_POOL',
  /** Its provider connection is switched off (0.2.10). */
  'CONNECTION_DISABLED',
  /** No planning cost rate in force for any model: every route answers cost_unknown (0.2.10). */
  'NO_PLANNING_RATE',
] as const;
export type SupplyNotInServiceReason = (typeof SUPPLY_NOT_IN_SERVICE_REASONS)[number];

export const supplyOverviewSchema = z.object({
  asOf: isoDateTime,
  accounts: z.object({
    /**
     * Capacity accounts the router can use now, for some request: a routable state, a paid term
     * running, routing on, an approved agreement inside its validity range, no open enforcement hold,
     * an enabled place in an active pool, a provider connection that is switched on and a planning
     * rate for some model. After a quota reset an account in state QUOTA_EXHAUSTED counts as not in
     * service until the next sweep (at most 60 s), although the router serves from it already.
     */
    active: z.number().int(),
    /** Every other capacity account that is not archived, with all that stands against it. */
    notInService: z.array(
      z.object({
        accountId: z.string(),
        accountName: z.string(),
        /** Never empty. */
        reasons: z.array(z.enum(SUPPLY_NOT_IN_SERVICE_REASONS)),
      }),
    ),
    /** Of the active ones: ending within 14 days, or marked EXPIRING. */
    expiring: z.number().int(),
    /** Not archived, in state DEGRADED or under an open enforcement hold. */
    degraded: z.number().int(),
    degradedAccountIds: z.array(z.string()),
  }),
  /** `null` = the capacity engine gives no answer. */
  capacity: z
    .object({
      /**
       * Active accounts only, by the unit of their tightest quota window; a window several accounts
       * share counts once. Units are never added to each other. Quota of accounts in `notInService`
       * is in no figure here, nor in the forecast.
       */
      byUnit: z.array(
        z.object({
          unit: z.enum(QUOTA_UNITS),
          accounts: z.number().int(),
          allowance: wholeAmountStringSchema,
          consumed: wholeAmountStringSchema,
          reserved: wholeAmountStringSchema,
          available: wholeAmountStringSchema,
          utilizationBps: z.number().int().nullable(),
          /** The weakest among the windows. */
          usageSource: z.enum(USAGE_SOURCES),
          confidence: z.enum(USAGE_CONFIDENCE),
        }),
      ),
      /** Active accounts without any quota: their capacity is unknown, and they do not route. */
      accountsWithoutQuota: z.number().int(),
    })
    .nullable(),
  /** Results of the current UTC month to date. */
  month: z.object({ from: isoDateTime, ...supplyResultFigures }),
  forecast: z.object({
    basis: z.literal('TRAILING_DAILY_AVERAGE'),
    /** How long the available capacity lasts at the pace of the last days. */
    capacityReserve: z.array(
      z.object({
        unit: z.enum(QUOTA_UNITS),
        available: wholeAmountStringSchema,
        /** `null` when the unit cannot be measured from usage. */
        averageDailyUnits: wholeAmountStringSchema.nullable(),
        /** Whole days; `null` without consumption. Ignores windows that reset before then. */
        daysOfCover: z.number().int().nullable(),
      }),
    ),
  }),
});
export type SupplyOverviewDto = z.infer<typeof supplyOverviewSchema>;

export const supplyMarginBreachQuerySchema = z.object({
  accountId: supplyId.optional(),
  modelId: supplyId.optional(),
});
export type SupplyMarginBreachQuery = z.infer<typeof supplyMarginBreachQuerySchema>;
export const supplyMarginBreachSchema = z.object({
  accountId: z.string(),
  accountName: z.string().nullable(),
  modelId: z.string(),
  agreementId: z.string(),
  supplierId: z.string(),
  costRateId: z.string(),
  /** Enabled routes of the model through this account. `null` = the gateway does not say which. */
  routeIds: z.array(z.string()).nullable(),
  /** Price lists on which the source is refused; others still use it. */
  prices: z
    .array(
      z.object({
        scope: z.enum(['PUBLIC', 'RESELLER', 'WORKSPACE']),
        workspaceId: z.string().nullable(),
        targetMarginBps: z.number().int(),
        /** Largest volume discount that can apply; it is already taken off the limits below. */
        discountBps: z.number().int(),
        dimensions: z
          .array(
            z.object({
              dimension: z.string(),
              /** Planning rate plus usage fee. */
              unitCost: nonNegativeMoneyStringSchema,
              /** Highest cost that still meets the target margin. */
              maximumUnitCost: nonNegativeMoneyStringSchema,
            }),
          )
          .min(1),
      }),
    )
    .min(1),
});
export type SupplyMarginBreachDto = z.infer<typeof supplyMarginBreachSchema>;
export const supplyMarginBreachesSchema = z.object({
  checkedAt: isoDateTime,
  breaches: z.array(supplyMarginBreachSchema),
  /**
   * Still used, but the margin is less than `alerts.marginWarningBps` (billing settings) above the
   * target. `maximumUnitCost` is then the cost that keeps that distance. The API always sends it.
   */
  warnings: z.array(supplyMarginBreachSchema).optional(),
});
export type SupplyMarginBreachesDto = z.infer<typeof supplyMarginBreachesSchema>;

export const supplyProcurementPlanQuerySchema = z.object({
  horizonDays: z.coerce.number().int().min(1).max(365).default(30),
  /** Capacity to keep beyond the expected demand. */
  reserveBps: z.coerce.number().int().min(0).max(10_000).default(2_000),
});
export type SupplyProcurementPlanQuery = z.output<typeof supplyProcurementPlanQuerySchema>;

const planFactorStatus = z.enum(['APPLIED', 'NOT_ENOUGH_DATA', 'NOT_AVAILABLE']);
export const supplyProcurementGroupSchema = z.object({
  /** Interchangeable subscriptions: one supplier, one plan, one allowance unit. */
  supplierId: z.string(),
  supplierName: z.string(),
  planId: z.string().nullable(),
  planName: z.string().nullable(),
  accountIds: z.array(z.string()),
  /** `null` = no rate card states an allowance: nothing can be recommended. */
  unit: z.enum(QUOTA_UNITS).nullable(),
  /** Result of the recorded history of these accounts, to date. */
  history: z.object({
    recognizedExpense: moneyStringSchema,
    incrementalExpense: moneyStringSchema,
    attributedNetRevenue: moneyStringSchema,
    grossProfit: moneyStringSchema,
    grossProfitBasis: supplyProfitBasisSchema,
    grossMarginBps: z.number().int().nullable(),
    pendingCostRecords: z.number().int(),
  }),
  /** Estimates. */
  forecast: z.object({
    averageDailyUnits: wholeAmountStringSchema.nullable(),
    demandUnits: wholeAmountStringSchema.nullable(),
    /** Paid and authorized allowance inside the horizon, times the target utilization. */
    availableUnits: wholeAmountStringSchema.nullable(),
    requiredUnits: wholeAmountStringSchema.nullable(),
    shortageUnits: wholeAmountStringSchema.nullable(),
    /** Available and not expected to be used. */
    unusedUnits: wholeAmountStringSchema.nullable(),
  }),
  recommendation: z.object({
    /** Subscriptions to buy or renew for the horizon; `null` = cannot be computed. */
    quantity: z.number().int().nullable(),
    expectedCost: nonNegativeMoneyStringSchema.nullable(),
    unavailable: z.enum(['NO_RATE_CARD', 'UNIT_NOT_MEASURABLE', 'NOT_ENOUGH_DATA']).nullable(),
    inputs: z.object({
      observedFrom: isoDateTime.nullable(),
      observedDays: z.number().int(),
      /** Demand of requests that were served; refused ones are not known. */
      observedUnits: wholeAmountStringSchema.nullable(),
      horizonDays: z.number().int(),
      reserveBps: z.number().int(),
      /** Accounts with an approved agreement, a routable state and a running or paid future term. */
      authorizedAccounts: z.number().int(),
      /** Of those: last paid term ends inside the horizon. */
      expiringAccounts: z.number().int(),
      /** What one more subscription brings inside the horizon, at its target utilization. */
      unitsPerSubscription: wholeAmountStringSchema.nullable(),
      costPerSubscription: nonNegativeMoneyStringSchema.nullable(),
      seasonality: z.object({
        status: planFactorStatus,
        /** Same days a year ago against the days before them; 10000 = no season. */
        factorBps: z.number().int().nullable(),
      }),
      /**
       * What was measured on these accounts over the days of `comparison`. INFORMATION: shown for the
       * operator's decision and part of no figure above. NOT_ENOUGH_DATA: none was ever attempted.
       */
      reliability: z.object({
        status: z.enum(['INFORMATION', 'NOT_ENOUGH_DATA', 'NOT_AVAILABLE']),
        /** An account that was never attempted and has no open incident is absent. */
        accounts: z.array(
          z.object({
            accountId: z.string(),
            attempts: z.number().int(),
            failures: z.number().int(),
            /** `null` = no traffic in these days. */
            errorRateBps: z.number().int().nullable(),
            /** Of successful attempts. */
            averageLatencyMs: z.number().int().nullable(),
            lastSuccessAt: isoDateTime.nullable(),
            lastFailureClass: z.enum(SUPPLY_FAILURE_CLASSES).nullable(),
            /** Now. */
            openIncidents: z.number().int(),
          }),
        ),
      }),
    }),
  }),
  /** The usage of the observed days at both prices. */
  comparison: z.object({
    from: isoDateTime,
    to: isoDateTime,
    /** Recognized fixed cost plus usage fees of the same days. */
    subscriptionCost: moneyStringSchema,
    /** The cheapest metered route of each model; `null` when a model has none, or without usage. */
    meteredCost: nonNegativeMoneyStringSchema.nullable(),
    modelsWithoutMeteredCost: z.array(z.string()),
  }),
});
export type SupplyProcurementGroupDto = z.infer<typeof supplyProcurementGroupSchema>;
export const supplyProcurementPlanSchema = z.object({
  asOf: isoDateTime,
  horizonDays: z.number().int(),
  advisory: z.literal(true),
  renewals: z.object({
    /** Accounts whose last paid term ends inside the horizon, soonest first. */
    items: z.array(
      z.object({
        accountId: z.string(),
        accountName: z.string(),
        termId: z.string(),
        endsAt: isoDateTime,
        daysRemaining: z.number().int(),
        /** Landed cost of the ending term; `null` when none is recorded. */
        expectedCost: moneyStringSchema.nullable(),
      }),
    ),
    /** Sum of the known costs. */
    requiredBudget: moneyStringSchema,
    unknownCosts: z.number().int(),
  }),
  groups: z.array(supplyProcurementGroupSchema),
});
export type SupplyProcurementPlanDto = z.infer<typeof supplyProcurementPlanSchema>;
