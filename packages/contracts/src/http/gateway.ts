// HTTP DTOs of the gateway domain's session-authenticated surface. File owner: NOVA.
// The customer dialects (`/v1/...`) are defined by the vendors' documentation, not here.
// Responses are { data }; lists marked "page" take ?cursor&limit and return { data, nextCursor }.
// Every state-changing request needs the CSRF header. Money is a USD string: responses always have
// nine fraction digits, requests accept 1 to 9 (`"0.15"`).
//
// Any member
//   GET    /api/models                                  -> ModelDto[] (usable models with this workspace's prices)
//   GET    /api/limits                                  -> LimitStatusDto[] (every limit that applies to me now)
//
// Workspace ADMIN: request and token limits of the current workspace
//   GET    /api/workspaces/current/rate-limits          -> RateLimitRuleDto[] (includes platform rules, editable: false)
//   POST   /api/workspaces/current/rate-limits          createRateLimitRuleSchema -> RateLimitRuleDto
//   PATCH  /api/workspaces/current/rate-limits/:id      updateRateLimitRuleSchema -> RateLimitRuleDto
//   DELETE /api/workspaces/current/rate-limits/:id      -> { ok: true }
//
// Operator: limits of any workspace, or of all of them
//   GET    /api/admin/rate-limits?workspaceId=          -> RateLimitRuleDto[] (all rules when omitted)
//   POST   /api/admin/rate-limits                       adminCreateRateLimitRuleSchema -> RateLimitRuleDto
//   PATCH  /api/admin/rate-limits/:id                   updateRateLimitRuleSchema -> RateLimitRuleDto
//   DELETE /api/admin/rate-limits/:id                   -> { ok: true }
//
// Operator: providers
//   GET    /api/admin/provider-kinds                    -> ProviderKindDto[] (what can be connected in this build)
//   GET    /api/admin/providers                         -> ProviderDto[]
//   POST   /api/admin/providers                         createProviderSchema -> ProviderDto (created disabled)
//   GET    /api/admin/providers/:id                     -> ProviderDto
//   PATCH  /api/admin/providers/:id                     updateProviderSchema -> ProviderDto
//          Changing the origin of baseUrl removes the stored credentials and disables the provider.
//          409 PROVIDER_IN_USE_BY_SUPPLY while supply accounts have credentials for it;
//          503 SUPPLY_USAGE_UNKNOWN when that cannot be checked.
//   PUT    /api/admin/providers/:id/credentials         setCredentialsSchema -> ProviderDto (write-only secret)
//   DELETE /api/admin/providers/:id/credentials         -> ProviderDto (also disables it)
//   POST   /api/admin/providers/:id/check               -> ProviderCheckDto (calls the provider's model list now)
//   POST   /api/admin/providers/:id/supplier-balance    -> SupplierBalanceReadDto. Asks the provider now,
//          through its documented free call; stores nothing. deepseek and moonshot only.
//   GET    /api/admin/providers/:id/health-history?hours=24  -> ProviderHealthHistoryDto (up to 168 hours)
//   GET    /api/admin/providers/:id/credit-entries      page of ProviderCreditEntryDto
//   POST   /api/admin/providers/:id/credit-purchases    createCreditPurchaseSchema -> ProviderDto
//   POST   /api/admin/providers/:id/confirmed-balances  confirmBalanceSchema -> ProviderDto
//
// Operator: models and routes. Customer prices are TERRA's endpoints; costs never leave /api/admin.
//   GET    /api/admin/models                            -> AdminModelDto[] (with routes)
//   POST   /api/admin/models                            createModelSchema -> AdminModelDto (created disabled)
//   PATCH  /api/admin/models/:id                        updateModelSchema -> AdminModelDto
//   POST   /api/admin/routes                            createRouteSchema -> AdminRouteDto (created disabled)
//   PATCH  /api/admin/routes/:id                        updateRouteSchema -> AdminRouteDto
//   GET    /api/admin/routes/:id/costs                  -> RouteCostDto[] (newest first, immutable)
//   POST   /api/admin/routes/:id/costs                  createRouteCostSchema -> RouteCostDto
//   GET    /api/admin/routing                           -> RoutingSettingsDto
//   PUT    /api/admin/routing                           routingSettingsSchema -> RoutingSettingsDto
//
// Operator: monitoring
//   GET    /api/admin/gateway/health                    -> GatewayHealthDto
//   GET    /api/admin/gateway/route-usage?days=30       -> RouteUsageDto[] (cost side of route profitability)
//
// Error codes (besides VALIDATION_ERROR, NOT_FOUND, FORBIDDEN)
//   400 INTERACTIVE_PLAN_ADDRESS (create, change of address, credentials, enabling),
//   400 PROVIDER_KIND_UNAVAILABLE, DESTINATION_NOT_ALLOWED (details.reason), UNKNOWN_CREDENTIAL_FIELD,
//       UNKNOWN_LIMIT_TARGET, AGREEMENT_PER_ACCOUNT (capacity types take the account's agreement)
//   409 PROVIDER_NOT_CONFIGURED (enable without credentials), PROVIDER_NAME_TAKEN, MODEL_EXISTS,
//       ROUTE_EXISTS, ROUTE_COST_MISSING (enable a route without a cost), DEMO_FIXTURE (a demo
//       provider, model or route cannot be changed that way), LIMIT_EXISTS
import { z } from 'zod';
import { isoDateTime } from './common.ts';
import { RATE_LIMIT_WINDOWS } from '../billing.ts';
import { MEDIA_OPERATIONS, PROVIDER_KINDS } from '../gateway.ts';
import { SUPPLY_TYPES } from '../supply.ts';
import { moneyStringSchema, nonNegativeMoneyStringSchema, usdAmountInputSchema } from '../money.ts';

const count = z.number().int().nonnegative();

// ---------- Customer API: Idempotency-Key ----------
/**
 * `error.code` and HTTP status of the synchronous /v1 and Gemini-compatible POST endpoints for a
 * repeated `Idempotency-Key`. Nothing was held, sent or charged for the refused request. A key is
 * free again when its first request was refused or failed with nothing charged and no hold left.
 */
export const IDEMPOTENCY_REFUSALS = {
  /** The first request with this key has not finished. Retry later (`Retry-After`). */
  idempotency_request_in_progress: 409,
  /** It has finished, or was cut off. It is not run again, and its answer is not stored. */
  idempotency_request_completed: 409,
  /** The key belongs to a different request of the workspace. */
  idempotency_key_reused: 422,
} as const;
export type IdempotencyRefusal = keyof typeof IDEMPOTENCY_REFUSALS;

/** Response headers of these refusals, about the first request. */
export const IDEMPOTENCY_HEADERS = {
  requestId: 'x-muxai-original-request-id',
  status: 'x-muxai-original-status',
  /**
   * Integer nano-USD, before any refund. Absent while the charge is not final: the usage is unknown
   * and an operator has yet to decide. Absent never means free.
   */
  chargeNanoUsd: 'x-muxai-original-charge-nano-usd',
} as const;

// ---------- Customer models ----------
export const unitPricesDtoSchema = z.object({
  /** USD per 1,000,000 tokens. */
  input: nonNegativeMoneyStringSchema,
  cachedInput: nonNegativeMoneyStringSchema,
  cacheWrite: nonNegativeMoneyStringSchema,
  output: nonNegativeMoneyStringSchema,
  perImage: nonNegativeMoneyStringSchema.optional(),
  perAudioSecond: nonNegativeMoneyStringSchema.optional(),
  perVideoSecond: nonNegativeMoneyStringSchema.optional(),
  perRequest: nonNegativeMoneyStringSchema.optional(),
});
export type UnitPricesDto = z.infer<typeof unitPricesDtoSchema>;

export const modelCapabilitiesDtoSchema = z.object({
  streaming: z.boolean(),
  tools: z.boolean(),
  structuredOutput: z.boolean(),
  vision: z.boolean(),
  embeddings: z.boolean(),
  image: z.boolean(),
  audio: z.boolean(),
  video: z.boolean(),
});
export type ModelCapabilitiesDto = z.infer<typeof modelCapabilitiesDtoSchema>;

export const mediaSupportSchema = z.object({
  operations: z.array(z.enum(MEDIA_OPERATIONS)).min(1),
  imageEdit: z.boolean().optional(),
  /** 'WxH' */
  sizes: z
    .array(z.string().regex(/^[1-9]\d{1,4}x[1-9]\d{1,4}$/))
    .max(50)
    .optional(),
  voices: z.array(z.string().min(1).max(100)).max(200).optional(),
  maxCount: z.number().int().min(1).max(10).optional(),
  maxDurationSeconds: z.number().int().min(1).max(86_400).optional(),
});

export const modelKindSchema = z.enum(['CHAT', 'EMBEDDING', 'IMAGE', 'AUDIO', 'VIDEO']);
export type ModelKind = z.infer<typeof modelKindSchema>;

export const modelDtoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  kind: modelKindSchema,
  capabilities: modelCapabilitiesDtoSchema,
  contextWindow: z.number().int().nullable(),
  maxOutputTokens: z.number().int().nullable(),
  /** null = not priced for this workspace, so it cannot be used. */
  prices: unitPricesDtoSchema.nullable(),
  demo: z.boolean(),
  /** Media operations; null for chat and embedding models. */
  media: mediaSupportSchema.nullable(),
});
export type ModelDto = z.infer<typeof modelDtoSchema>;

// ---------- Rate limits ----------
export const rateLimitWindowSchema = z.enum(RATE_LIMIT_WINDOWS);
/** What a rule counts. `plan` limits come from the subscription plan and have no rule here. */
export const rateLimitRuleScopeSchema = z.enum(['workspace', 'member', 'api_key', 'model']);
export type RateLimitRuleScope = z.infer<typeof rateLimitRuleScopeSchema>;

const limitValue = z.number().int().positive().max(1_000_000_000_000).nullable();
const atLeastOneLimit = (v: { maxRequests?: number | null; maxTokens?: number | null }) =>
  (v.maxRequests ?? null) !== null || (v.maxTokens ?? null) !== null;

export const rateLimitRuleDtoSchema = z.object({
  id: z.string(),
  /** null = applies to every workspace, each counted separately (operator rules only). */
  workspaceId: z.string().nullable(),
  scope: rateLimitRuleScopeSchema,
  /** User, API key or model ID. null = each member / key / model separately; always null for `workspace`. */
  targetId: z.string().nullable(),
  targetName: z.string().nullable(),
  window: rateLimitWindowSchema,
  maxRequests: count.nullable(),
  maxTokens: count.nullable(),
  enabled: z.boolean(),
  /** false for platform rules shown to a workspace admin. */
  editable: z.boolean(),
  updatedAt: isoDateTime,
});
export type RateLimitRuleDto = z.infer<typeof rateLimitRuleDtoSchema>;

const ruleShape = {
  scope: rateLimitRuleScopeSchema,
  targetId: z.string().min(1).max(256).nullable().default(null),
  window: rateLimitWindowSchema,
  maxRequests: limitValue.default(null),
  maxTokens: limitValue.default(null),
  enabled: z.boolean().default(true),
};
const workspaceHasNoTarget = (v: { scope: string; targetId: string | null }) =>
  v.scope !== 'workspace' || v.targetId === null;

export const createRateLimitRuleSchema = z
  .object(ruleShape)
  .refine(atLeastOneLimit, { message: 'set maxRequests or maxTokens', path: ['maxRequests'] })
  .refine(workspaceHasNoTarget, {
    message: 'must be null for the workspace scope',
    path: ['targetId'],
  });
export type CreateRateLimitRule = z.infer<typeof createRateLimitRuleSchema>;

export const adminCreateRateLimitRuleSchema = z
  .object({ ...ruleShape, workspaceId: z.string().min(1).nullable() })
  .refine(atLeastOneLimit, { message: 'set maxRequests or maxTokens', path: ['maxRequests'] })
  .refine(workspaceHasNoTarget, {
    message: 'must be null for the workspace scope',
    path: ['targetId'],
  });
export type AdminCreateRateLimitRule = z.infer<typeof adminCreateRateLimitRuleSchema>;

export const updateRateLimitRuleSchema = z.object({
  maxRequests: limitValue.optional(),
  maxTokens: limitValue.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateRateLimitRule = z.infer<typeof updateRateLimitRuleSchema>;

export const limitStatusDtoSchema = z.object({
  scope: z.enum(['workspace', 'member', 'api_key', 'model', 'plan']),
  targetId: z.string().nullable(),
  window: rateLimitWindowSchema,
  metric: z.enum(['requests', 'tokens']),
  /** Sliding window: usage of the last minute, five minutes, ... */
  current: count,
  limit: count,
  remaining: count,
  /** Whole percent, may exceed 100. */
  percent: count,
  /** Warning level reached: 70, 90 or 100; null below 70. */
  warning: z.union([z.literal(70), z.literal(90), z.literal(100)]).nullable(),
  /** When the oldest counted usage leaves the window; null when nothing is counted. */
  resetAt: isoDateTime.nullable(),
});
export type LimitStatusDto = z.infer<typeof limitStatusDtoSchema>;

// ---------- Providers ----------
export const providerKindSchema = z.enum(PROVIDER_KINDS);
export const providerKindDtoSchema = z.object({
  kind: providerKindSchema,
  label: z.string(),
  /** `planned` = no adapter in this build; `demo_only` = exists only in DEMO mode. */
  availability: z.enum(['available', 'demo_only', 'planned']),
  /**
   * `unverified` = implemented from the vendor's documentation and tested against a local mock, never
   * against the real service. The UI has to say so.
   */
  verification: z.enum(['unverified', 'not_applicable']),
  /** Prefill for baseUrl; null = the operator has to enter it. */
  defaultBaseUrl: z.string().nullable(),
  /** Official documentation the adapter was written from, and the day it was read. */
  sources: z.array(z.string()),
  checkedOn: z.string().nullable(),
  notes: z.array(z.string()),
  /** Credential fields to ask for. */
  credentialFields: z.array(
    z.object({ name: z.string(), label: z.string(), required: z.boolean() }),
  ),
});
export type ProviderKindDto = z.infer<typeof providerKindDtoSchema>;

/**
 * ready: enabled, configured, not known to be failing. unhealthy: recent checks failed.
 * not_configured: required credentials are missing. unavailable: no adapter for it in this mode.
 */
export const providerStatusSchema = z.enum([
  'ready',
  'disabled',
  'not_configured',
  'unhealthy',
  'unavailable',
]);
export type ProviderStatus = z.infer<typeof providerStatusSchema>;

export const providerBalanceDtoSchema = z.object({
  /** Last balance an operator read from the supplier. */
  confirmed: moneyStringSchema.nullable(),
  confirmedAt: isoDateTime.nullable(),
  /** Confirmed balance + later purchases - later metered supplier cost. null without any record. */
  estimated: moneyStringSchema.nullable(),
  /** Attempts since then whose cost is unknown and therefore not subtracted. */
  unmeteredAttempts: count,
  lowBalanceThreshold: nonNegativeMoneyStringSchema.nullable(),
  low: z.boolean(),
});
export type ProviderBalanceDto = z.infer<typeof providerBalanceDtoSchema>;

/** Reported by the supplier, in its own currencies. Never converted, never a quota, never stored. */
export const supplierBalanceReadDtoSchema = z.object({
  report: z
    .object({
      source: z.literal('supplier'),
      reportedAt: isoDateTime,
      /** The supplier's own "can call the API" flag, when it gives one. */
      available: z.boolean().nullable(),
      /** Decimal strings exactly as sent; negative where the supplier allows debt. */
      balances: z.array(
        z.object({
          currency: z.string(),
          total: z.string(),
          granted: z.string().nullable(),
          toppedUp: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  /** Why there is no report. */
  reason: z
    .enum([
      /** This kind has no documented free balance call. */
      'NOT_DOCUMENTED',
      'NOT_CONFIGURED',
      /** Not an address of the supplier's documentation. */
      'ADDRESS_NOT_DOCUMENTED',
      /** Demo mode calls this computer only. */
      'NOT_CALLED_IN_DEMO_MODE',
      'REFUSED_BY_SUPPLIER',
      'UNAVAILABLE',
      'UNREADABLE_ANSWER',
    ])
    .nullable(),
});
export type SupplierBalanceReadDto = z.infer<typeof supplierBalanceReadDtoSchema>;

export const providerDtoSchema = z.object({
  id: z.string(),
  kind: providerKindSchema,
  name: z.string(),
  baseUrl: z.string(),
  enabled: z.boolean(),
  demo: z.boolean(),
  status: providerStatusSchema,
  credentials: z.object({
    configured: z.boolean(),
    /** Field name -> last four characters, or null when the value is too short to show any. */
    hints: z.record(z.string(), z.string().nullable()),
    updatedAt: isoDateTime.nullable(),
  }),
  options: z.record(z.string(), z.unknown()),
  /** Next renewal of the supplier contract or credit, date only (YYYY-MM-DD). */
  renewalDate: z.string().nullable(),
  health: z.object({
    status: z.enum(['UNKNOWN', 'HEALTHY', 'UNHEALTHY']),
    checkedAt: isoDateTime.nullable(),
    latencyMs: count.nullable(),
    detail: z.string().nullable(),
  }),
  balance: providerBalanceDtoSchema,
  /** Capacity types route only through supply accounts and need no credentials here. */
  supplyType: z.enum(SUPPLY_TYPES),
  supplierId: z.string().nullable(),
  /** Metered supply only: while attached, the agreement gates every request. */
  supplyAgreementId: z.string().nullable(),
  routeCount: count,
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});
export type ProviderDto = z.infer<typeof providerDtoSchema>;

/** Options of providers and routes; they override the defaults of the kind; unknown keys are rejected. */
export const providerOptionsSchema = z.strictObject({
  maxTokensParam: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  /** false when the server rejects `stream_options`. */
  includeUsage: z.boolean().optional(),
  requiresApiKey: z.boolean().optional(),
  /** Claude API version; 2023-06-01 accepts temperature and top_p on models that have them. */
  anthropicVersion: z.enum(['2023-06-01', '2026-10-21']).optional(),
  /** false when the server has no free endpoint to check. */
  healthCheck: z.boolean().optional(),
  /** false when the server has no JSON schema output: such requests are refused instead of sent. */
  jsonSchema: z.boolean().optional(),
  /** Bedrock: needed when the address is not bedrock-runtime.{region}.amazonaws.com. */
  region: z
    .string()
    .regex(/^[a-z0-9-]{1,50}$/)
    .optional(),
  /** Vertex AI: default is the project of the service account. */
  project: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.:-]{1,99}$/)
    .optional(),
  /** Vertex AI: default is the location in the address, else `global`. */
  location: z
    .string()
    .regex(/^[a-z0-9-]{1,50}$/)
    .optional(),
  /** Optional request parameters this server does not support. */
  omitParameters: z
    .array(
      z.enum([
        'temperature',
        'top_p',
        'seed',
        'frequency_penalty',
        'presence_penalty',
        'parallel_tool_calls',
        'reasoning_effort',
      ]),
    )
    .optional(),
});
export type ProviderOptions = z.infer<typeof providerOptionsSchema>;

const providerName = z.string().trim().min(1).max(100);
const dateOnly = z.iso.date();
const supplyReference = z.string().trim().min(1).max(64).nullable();

export const createProviderSchema = z.object({
  kind: providerKindSchema,
  name: providerName,
  baseUrl: z.string().trim().min(1).max(500),
  options: providerOptionsSchema.default({}),
  renewalDate: dateOnly.nullable().default(null),
  lowBalanceThreshold: usdAmountInputSchema.nullable().default(null),
  supplyType: z.enum(SUPPLY_TYPES).default('DIRECT_METERED'),
  supplierId: supplyReference.default(null),
  supplyAgreementId: supplyReference.default(null),
});
export type CreateProvider = z.infer<typeof createProviderSchema>;

export const updateProviderSchema = z.object({
  name: providerName.optional(),
  baseUrl: z.string().trim().min(1).max(500).optional(),
  options: providerOptionsSchema.optional(),
  enabled: z.boolean().optional(),
  renewalDate: dateOnly.nullable().optional(),
  lowBalanceThreshold: usdAmountInputSchema.nullable().optional(),
  supplyType: z.enum(SUPPLY_TYPES).optional(),
  supplierId: supplyReference.optional(),
  supplyAgreementId: supplyReference.optional(),
});
export type UpdateProvider = z.infer<typeof updateProviderSchema>;

/** Replaces every stored field. Values are never returned. */
export const setCredentialsSchema = z.object({
  credentials: z.record(z.string().min(1).max(64), z.string().trim().min(1).max(8_192)),
});
export type SetCredentials = z.infer<typeof setCredentialsSchema>;

export const providerCheckDtoSchema = z.object({
  ok: z.boolean(),
  latencyMs: count,
  detail: z.string().nullable(),
  provider: providerDtoSchema,
});
export type ProviderCheckDto = z.infer<typeof providerCheckDtoSchema>;

export const providerCreditEntryDtoSchema = z.object({
  id: z.string(),
  type: z.enum(['PURCHASE', 'CONFIRMED_BALANCE']),
  /** Credit received, or the balance read from the supplier. */
  amount: moneyStringSchema,
  /** Purchases only: fees paid on top (payment, exchange, tax). */
  fees: nonNegativeMoneyStringSchema.nullable(),
  reference: z.string().nullable(),
  note: z.string().nullable(),
  occurredAt: isoDateTime,
  createdByUserId: z.string().nullable(),
});
export type ProviderCreditEntryDto = z.infer<typeof providerCreditEntryDtoSchema>;

const reference = z.string().trim().min(1).max(200).nullable().default(null);
const note = z.string().trim().min(1).max(500).nullable().default(null);
export const createCreditPurchaseSchema = z.object({
  amount: usdAmountInputSchema,
  fees: usdAmountInputSchema.default('0.000000000'),
  reference,
  note,
  /** Default: now. Must not be in the future. */
  occurredAt: isoDateTime.optional(),
});
export type CreateCreditPurchase = z.infer<typeof createCreditPurchaseSchema>;
export const confirmBalanceSchema = z.object({ amount: usdAmountInputSchema, note });
export type ConfirmBalance = z.infer<typeof confirmBalanceSchema>;

// ---------- Models and routes (operator) ----------
export const routeCostDtoSchema = z.object({
  id: z.string(),
  routeId: z.string(),
  supplierPrices: unitPricesDtoSchema,
  /** Fees on top of the supplier price, basis points. */
  procurementFeeBps: count,
  /** supplierPrices x (1 + fee), rounded up: what routing and margins use. */
  landedCosts: unitPricesDtoSchema,
  effectiveFrom: isoDateTime,
  source: z.string().nullable(),
  current: z.boolean(),
  createdAt: isoDateTime,
});
export type RouteCostDto = z.infer<typeof routeCostDtoSchema>;

export const adminRouteDtoSchema = z.object({
  id: z.string(),
  modelId: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  upstreamModel: z.string(),
  enabled: z.boolean(),
  /** Lower is preferred between routes of near-equal score. */
  priority: z.number().int(),
  /** Capabilities removed for this route although the model has them. */
  disabledCapabilities: z.array(modelCapabilitiesDtoSchema.keyof()),
  contextWindow: count.nullable(),
  maxConcurrency: count.nullable(),
  firstContentTimeoutMs: count,
  idleTimeoutMs: count,
  totalTimeoutMs: count,
  options: z.record(z.string(), z.unknown()),
  /** null = no cost recorded: the route cannot be enabled. */
  currentCost: routeCostDtoSchema.nullable(),
});
export type AdminRouteDto = z.infer<typeof adminRouteDtoSchema>;

export const adminModelDtoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  kind: modelKindSchema,
  capabilities: modelCapabilitiesDtoSchema,
  contextWindow: count.nullable(),
  maxOutputTokens: count.nullable(),
  media: mediaSupportSchema.nullable(),
  enabled: z.boolean(),
  demo: z.boolean(),
  routes: z.array(adminRouteDtoSchema),
  updatedAt: isoDateTime,
});
export type AdminModelDto = z.infer<typeof adminModelDtoSchema>;

const positiveInt = z.number().int().positive().max(100_000_000);
const modelFields = {
  displayName: z.string().trim().min(1).max(120),
  capabilities: modelCapabilitiesDtoSchema,
  contextWindow: positiveInt.nullable(),
  maxOutputTokens: positiveInt.nullable(),
  /** Needed for IMAGE, AUDIO and VIDEO models. */
  media: mediaSupportSchema.nullable().optional(),
};
export const createModelSchema = z
  .object({
    /** The ID customers send. Cannot be changed later. */
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/, 'lowercase letters, digits and . _ : / -'),
    kind: modelKindSchema.default('CHAT'),
    ...modelFields,
  })
  .refine((v) => v.kind === 'CHAT' || v.kind === 'EMBEDDING' || !!v.media, {
    message: 'image, audio and video models need their supported operations',
    path: ['media'],
  });
export type CreateModel = z.infer<typeof createModelSchema>;
export const updateModelSchema = z.object({ ...modelFields, enabled: z.boolean() }).partial();
export type UpdateModel = z.infer<typeof updateModelSchema>;

const timeoutMs = z.number().int().min(1_000).max(3_600_000);
const routeFields = {
  priority: z.number().int().min(0).max(10_000),
  disabledCapabilities: z.array(modelCapabilitiesDtoSchema.keyof()),
  contextWindow: positiveInt.nullable(),
  maxConcurrency: z.number().int().positive().max(100_000).nullable(),
  firstContentTimeoutMs: timeoutMs,
  idleTimeoutMs: timeoutMs,
  totalTimeoutMs: timeoutMs,
  options: providerOptionsSchema,
};
export const createRouteSchema = z.object({
  modelId: z.string().min(1),
  providerId: z.string().min(1),
  /** Exactly as the supplier's documentation names it. */
  upstreamModel: z.string().trim().min(1).max(200),
  ...z.object(routeFields).partial().shape,
});
export type CreateRoute = z.infer<typeof createRouteSchema>;
export const updateRouteSchema = z.object({ ...routeFields, enabled: z.boolean() }).partial();
export type UpdateRoute = z.infer<typeof updateRouteSchema>;

const usdPrices = {
  input: usdAmountInputSchema,
  cachedInput: usdAmountInputSchema,
  cacheWrite: usdAmountInputSchema,
  output: usdAmountInputSchema,
  perImage: usdAmountInputSchema.optional(),
  perAudioSecond: usdAmountInputSchema.optional(),
  perVideoSecond: usdAmountInputSchema.optional(),
  perRequest: usdAmountInputSchema.optional(),
};
/** Creates a new immutable version. Past usage keeps the version it was served with. */
export const createRouteCostSchema = z.object({
  supplierPrices: z.object(usdPrices),
  procurementFeeBps: z.number().int().min(0).max(100_000).default(0),
  /** Default: now. Must not be in the past. */
  effectiveFrom: isoDateTime.optional(),
  /** Price list URL or invoice reference. */
  source: z.string().trim().min(1).max(500).nullable().default(null),
});
export type CreateRouteCost = z.infer<typeof createRouteCostSchema>;

const weight = z.number().int().min(0).max(100);
export const routingSettingsSchema = z
  .object({
    /** Relative importance, 0 to 100 each; at least one above 0. */
    costWeight: weight,
    reliabilityWeight: weight,
    latencyWeight: weight,
    capacityWeight: weight,
    /** Routes within this many score points (0 to 100) of the best share traffic. */
    balanceTolerance: weight,
  })
  .refine((v) => v.costWeight + v.reliabilityWeight + v.latencyWeight + v.capacityWeight > 0, {
    message: 'at least one weight must be above 0',
    path: ['costWeight'],
  });
export type RoutingSettingsDto = z.infer<typeof routingSettingsSchema>;

// ---------- Monitoring (operator) ----------
export const breakerStateSchema = z.enum(['closed', 'open', 'half_open']);
export const routeHealthDtoSchema = z.object({
  routeId: z.string(),
  modelId: z.string(),
  upstreamModel: z.string(),
  enabled: z.boolean(),
  breaker: breakerStateSchema,
  /** Paused until then by the breaker or by an upstream rate limit. */
  pausedUntil: isoDateTime.nullable(),
  inFlight: count,
  maxConcurrency: count.nullable(),
  /** Last hour, from attempt records. */
  attempts: count,
  failures: count,
  /** Percent with one decimal; null without attempts. */
  errorRate: z.number().nullable(),
  firstContentP50Ms: count.nullable(),
  firstContentP95Ms: count.nullable(),
  lastSuccessAt: isoDateTime.nullable(),
  lastFailureAt: isoDateTime.nullable(),
  /**
   * Fixed-price capacity: the route runs through supply accounts. `breaker`, `pausedUntil` and
   * `inFlight` then sum them up: the route is open or paused only when every account is. Details
   * per account: GET /api/admin/supply/health. `null` for provider-level supply.
   */
  accounts: z.object({ total: count, paused: count }).nullable(),
});
export type RouteHealthDto = z.infer<typeof routeHealthDtoSchema>;

export const failedRequestDtoSchema = z.object({
  requestId: z.string(),
  workspaceId: z.string(),
  modelId: z.string(),
  /** INTERRUPTED: the process died; what was delivered and used is unknown. */
  status: z.enum(['PARTIAL', 'FAILED', 'INTERRUPTED']),
  errorCode: z.string().nullable(),
  createdAt: isoDateTime,
  attempts: z.array(
    z.object({
      routeId: z.string(),
      result: z.string(),
      detail: z.string().nullable(),
      totalMs: count,
    }),
  ),
});
export type FailedRequestDto = z.infer<typeof failedRequestDtoSchema>;

export const gatewayHealthDtoSchema = z.object({
  generatedAt: isoDateTime,
  /** `local` = Redis is unreachable: breaker state is per process and configured limits fail closed. */
  sharedState: z.enum(['redis', 'local']),
  providers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: providerKindSchema,
      /** Built-in demonstration or synthetic supply: always to be labelled as such. */
      demo: z.boolean(),
      supplyType: z.enum(SUPPLY_TYPES),
      status: providerStatusSchema,
      checkedAt: isoDateTime.nullable(),
      latencyMs: count.nullable(),
      detail: z.string().nullable(),
      routes: z.array(routeHealthDtoSchema),
    }),
  ),
  /** Requests whose settlement is still unconfirmed after a minute. */
  unconfirmedSettlements: count,
  /** Newest first, at most 20. Requests the client cancelled are not listed. */
  recentFailures: z.array(failedRequestDtoSchema),
});
export type GatewayHealthDto = z.infer<typeof gatewayHealthDtoSchema>;

export const routeUsageDtoSchema = z.object({
  routeId: z.string(),
  modelId: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  attempts: count,
  successes: count,
  inputTokens: count,
  cachedInputTokens: count,
  cacheWriteTokens: count,
  outputTokens: count,
  images: count,
  audioSeconds: z.number().nonnegative(),
  videoSeconds: z.number().nonnegative(),
  /** Metered at supplier prices, without procurement fees. */
  supplierCost: nonNegativeMoneyStringSchema,
  /** Attempts that reached the provider without a known cost. */
  unmeteredAttempts: count,
});
export type RouteUsageDto = z.infer<typeof routeUsageDtoSchema>;

export const routeUsageQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(366).default(30),
});
export type RouteUsageQuery = z.infer<typeof routeUsageQuerySchema>;

export const healthHistoryQuerySchema = z.object({
  hours: z.coerce.number().int().min(1).max(168).default(24),
});
export type HealthHistoryQuery = z.infer<typeof healthHistoryQuerySchema>;
export const providerHealthHistoryDtoSchema = z.object({
  providerId: z.string(),
  from: isoDateTime,
  to: isoDateTime,
  checks: count,
  failures: count,
  /** Share of successful checks in percent, one decimal, rounded down; null without checks. */
  availability: z.number().nullable(),
  bucketMinutes: count,
  /** Oldest first. A period without checks has no entry: show it as unknown, not as healthy. */
  buckets: z.array(
    z.object({
      start: isoDateTime,
      checks: count,
      failures: count,
      averageLatencyMs: count,
    }),
  ),
  /** Newest first, at most 20. */
  recentFailures: z.array(z.object({ checkedAt: isoDateTime, detail: z.string().nullable() })),
});
export type ProviderHealthHistoryDto = z.infer<typeof providerHealthHistoryDtoSchema>;

export const adminRateLimitsQuerySchema = z.object({ workspaceId: z.string().min(1).optional() });
