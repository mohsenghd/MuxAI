// Phase 3: supplier connection profiles (docs/PHASE3_SPEC.md, docs/planning/phase3/T01-plan.md).
// Owner: ASTRA. The registry of profiles lives in packages/gateway/src/supply/profiles (NOVA).
//
// A profile describes ONE product of ONE seller: where it is called, with which kind of
// credential, what its answers look like and what the seller's documents say about quota, overage
// and permitted use. A profile is data read by fixed code: it never carries a script, a template
// that is executed, a free-form path, a browser session or a portal password.
//
// A model name does not identify the seller. Two profiles can serve the same model family, and an
// agreement is always with the seller of the profile, never with "the model".
import type {
  QuotaUnit,
  SupplierQuotaReport,
  Supported,
  SupplyAdapterCapabilities,
  SupplyFailureClass,
} from './supply.ts';
import type { UpstreamContext } from './gateway.ts';

// ---------- 1. Vocabulary ----------

/** Model families this build knows by name. `other` = any further compatible family. */
export const SUPPLIER_FAMILIES = ['glm', 'deepseek', 'qwen', 'kimi', 'other'] as const;
export type SupplierFamily = (typeof SUPPLIER_FAMILIES)[number];

/**
 * Where the facts of a profile come from. Reported separately everywhere (matrix, console, QA):
 * OFFICIAL_API: the vendor's public, documented API product.
 * NEGOTIATED_CAPACITY: capacity sold under a contract by the vendor or an independent seller,
 *   with its own documented access method. Nothing public documents it.
 * SYNTHETIC: a local fixture. Never present in live mode.
 */
export const PROFILE_CHANNELS = ['OFFICIAL_API', 'NEGOTIATED_CAPACITY', 'SYNTHETIC'] as const;
export type ProfileChannel = (typeof PROFILE_CHANNELS)[number];

/**
 * How the capacity behind a connection is paid for.
 * METERED: pay per use from a balance. A balance is not a quota.
 * BUNDLE: a prepaid amount of usage that depletes. Not renewable by itself.
 * FIXED: a fixed price for a term with a quota that resets on the seller's schedule.
 * HYBRID: BUNDLE or FIXED plus metered overflow, which needs its own authorization and a cap.
 */
export const COMMERCIAL_MODES = ['METERED', 'BUNDLE', 'FIXED', 'HYBRID'] as const;
export type CommercialMode = (typeof COMMERCIAL_MODES)[number];

/**
 * What the seller documents about use beyond the prepaid amount.
 * HARD_STOP: requests are refused when it is used up.
 * AUTOMATIC_METERED: the seller goes on and charges pay-as-you-go.
 * UNKNOWN: not documented; treated exactly like AUTOMATIC_METERED.
 */
export const OVERAGE_BEHAVIOURS = ['HARD_STOP', 'AUTOMATIC_METERED', 'UNKNOWN'] as const;
export type OverageBehaviour = (typeof OVERAGE_BEHAVIOURS)[number];

/**
 * Whether the product may carry customer traffic of a commercial backend at all.
 * PERMITTED_BY_PUBLIC_TERMS: the public API product (metered use under the vendor's API terms).
 * REQUIRES_AGREEMENT: only under a written agreement with this seller that covers resale.
 * INTERACTIVE_ONLY: a consumer, coding or interactive plan whose terms limit it to a person's own
 *   interactive use. Never routed, whatever agreement record exists: a separate negotiated
 *   product gets its own profile.
 */
export const COMMERCIAL_USE = [
  'PERMITTED_BY_PUBLIC_TERMS',
  'REQUIRES_AGREEMENT',
  'INTERACTIVE_ONLY',
] as const;
export type CommercialUse = (typeof COMMERCIAL_USE)[number];

/** How an account is reached. PORTAL_LOGIN_ONLY is inventory only: it is never connected. */
export const ACCESS_METHODS = ['PROGRAMMATIC_CREDENTIAL', 'PORTAL_LOGIN_ONLY'] as const;
export type AccessMethod = (typeof ACCESS_METHODS)[number];

/** The header schemes fixed code can send. Nothing else can be configured. */
export const PROFILE_AUTH_SCHEMES = ['AUTHORIZATION_BEARER', 'X_API_KEY', 'API_KEY'] as const;
export type ProfileAuthScheme = (typeof PROFILE_AUTH_SCHEMES)[number];

/** Wire dialect of the chat endpoint. */
export const PROFILE_DIALECTS = ['openai_chat_completions'] as const;
export type ProfileDialect = (typeof PROFILE_DIALECTS)[number];

/**
 * The fixed set of response parsers. A profile names one per function; a seller whose answers
 * need another shape needs a new parser in code, reviewed like any other code.
 * NOVA may extend the lists with the registry; each id is implemented in packages/gateway.
 */
export const USAGE_PARSERS = ['openai_usage', 'deepseek_usage'] as const;
export type UsageParserId = (typeof USAGE_PARSERS)[number];
export const ERROR_PARSERS = [
  'openai_error',
  'zai_error',
  'dashscope_error',
  'moonshot_error',
] as const;
export type ErrorParserId = (typeof ERROR_PARSERS)[number];
export const BALANCE_PARSERS = ['deepseek_user_balance', 'moonshot_users_me_balance'] as const;
export type BalanceParserId = (typeof BALANCE_PARSERS)[number];
export const QUOTA_PARSERS = ['synthetic_quota_v1'] as const;
export type QuotaParserId = (typeof QUOTA_PARSERS)[number];
export const IDENTITY_PARSERS = ['synthetic_account_v1'] as const;
export type IdentityParserId = (typeof IDENTITY_PARSERS)[number];

// ---------- 2. The profile ----------

/** A dated source. Every fact of a profile that is not `null` rests on at least one. */
export interface ProfileSource {
  url: string;
  /** ISO date the page was read. */
  checkedOn: string;
  /** What was taken from it, in a few words. */
  covers: string;
}

/** A documented endpoint besides chat. `path` is fixed text below the profile's base, never a template. */
export interface ProfileEndpoint<Parser extends string> {
  method: 'GET';
  path: string;
  parser: Parser;
  /**
   * True when the call costs nothing at the seller: either the seller says so, or it is an account
   * query (balance, identity, usage report) that the seller documents as part of its API and that
   * its price list does not charge for (D-P3-15); the profile's sources then name that price list.
   * An inference endpoint is never free.
   */
  free: boolean;
}

export interface ProfileRegion {
  /** The seller's own name of the region, e.g. `ap-southeast-1`. */
  id: string;
  label: string;
  /**
   * Allowed base addresses, https only. A `{name}` part stands for one host label the operator
   * supplies (e.g. a workspace id) and is validated as a single DNS label.
   */
  baseUrls: string[];
}

export interface ProfileModel {
  /** The seller's model id, exactly as documented. */
  upstreamModel: string;
  /** Suggested MuxAI model id; the operator maps it in the wizard. */
  suggestedModelId: string | null;
  streaming: boolean;
  notes?: string;
}

/** What one error answer means. First match wins; without a match the HTTP status decides. */
export interface ProfileErrorRule {
  status?: number;
  /** Compared with the code or type the error parser extracted. Exact match, never a pattern. */
  code?: string;
  failureClass: SupplyFailureClass;
  check: ConnectionCheckStatus;
}

export interface SupplierProfile {
  /** Stable id, lower case, e.g. `zai-api-bundle`. With `version` it is what a connection stores. */
  id: string;
  /** Raised when a fact changes. A connection keeps the version it was approved with. */
  version: number;
  family: SupplierFamily;
  channel: ProfileChannel;
  /** The actual seller (legal or trade name) and its product or SKU, as on the seller's documents. */
  seller: string;
  product: string;
  label: { en: string; fa: string };
  commercialUse: CommercialUse;
  /** Modes the product can be registered under. Empty for INTERACTIVE_ONLY. */
  commercialModes: CommercialMode[];
  overage: OverageBehaviour;
  /** True when the seller documents a way to make it refuse use beyond the prepaid amount. */
  supplierHardStopAvailable: boolean;
  dialect: ProfileDialect;
  auth: ProfileAuthScheme;
  credentialKinds: readonly string[];
  /** Empty when the seller gives the address per contract: the operator enters it, https only. */
  regions: ProfileRegion[];
  /** Below the base address. */
  chatPath: string;
  models: ProfileModel[];
  usage: { parser: UsageParserId; inResponse: boolean; inStream: boolean };
  errors: { parser: ErrorParserId; rules: ProfileErrorRule[] };
  /** `null` = the seller documents none. Never guessed. */
  connectionCheck: ProfileEndpoint<BalanceParserId | QuotaParserId | IdentityParserId> | null;
  balance: ProfileEndpoint<BalanceParserId> | null;
  quota: ProfileEndpoint<QuotaParserId> | null;
  identity: ProfileEndpoint<IdentityParserId> | null;
  /** Units the seller charges in; a quota definition of this connection uses one of them. */
  chargeUnits: QuotaUnit[];
  /** How and when a quota resets, as documented. `null` = not documented: the operator enters it and it is labelled manual. */
  reset: {
    kind: 'NEVER' | 'SUPPLIER_SCHEDULE' | 'CALENDAR';
    timezone: string | null;
    note: string;
  } | null;
  /** Whether several keys of one account draw on one quota (they never add capacity). */
  keysShareAccountQuota: boolean;
  /**
   * Key prefixes this seller documents for its interactive-only products (0.3.3). A credential
   * that starts with one is refused before any network call (PRODUCT_NOT_PERMITTED). Only
   * documented prefixes, each with its source; a prefix is never guessed.
   */
  refusedKeyPrefixes?: { prefix: string; product: string; source: ProfileSource }[];
  /** What must be on file before the connection can serve. Shown in the wizard. */
  requires: string[];
  sources: ProfileSource[];
  notes: string[];
}

/** Identifies the profile a connection was made with. Stored in the provider's options. */
export interface ProfileRef {
  profileId: string;
  profileVersion: number;
  /** Region id of the profile, when it has regions. */
  region: string | null;
}

// ---------- 3. Connection check ----------

/**
 * What a connection check found. Never a billable request: where the seller has no free call the
 * answer is VERIFICATION_PENDING, not a pass.
 */
export const CONNECTION_CHECK_STATUSES = [
  /** A free, documented call answered for this credential. Proves connectivity, not authorization. */
  'VERIFIED',
  /** The seller documents no free check. An authorized, isolated test request is needed. */
  'VERIFICATION_PENDING',
  /** No credential, no base address or an incomplete profile reference. */
  'NOT_CONFIGURED',
  /** The seller issued a portal login only. Nothing is stored and nothing is called. */
  'PENDING_TECHNICAL_ACCESS',
  'INVALID_SECRET',
  /** Refused as invalid where the seller binds keys to regions: the key may belong to another region. */
  'INVALID_SECRET_OR_REGION',
  'TERM_EXPIRED',
  'INSUFFICIENT_BALANCE',
  'RATE_LIMITED',
  'SHARED_QUOTA_EXHAUSTED',
  /** The product is interactive-only or the credential belongs to such a product. */
  'PRODUCT_NOT_PERMITTED',
  /** The seller's own account report says the account is restricted or suspended (0.3.5). */
  'ACCOUNT_RESTRICTED',
  /** Timeout, malformed or unexpected answer: nothing is concluded about the account. */
  'UNKNOWN_UPSTREAM_RESULT',
] as const;
export type ConnectionCheckStatus = (typeof CONNECTION_CHECK_STATUSES)[number];

export interface ConnectionCheckResult {
  ok: boolean;
  status: ConnectionCheckStatus;
  /** Sanitized: never the seller's text, a header or a credential. */
  detail?: string;
  failureClass?: SupplyFailureClass;
  checkedAt: string;
}

// ---------- 4. Balance ----------

/**
 * A seller's account balance. Not a quota and not a subscription allowance: it is shown, used
 * for exposure and low-balance warnings, and never turned into capacity.
 * Amounts are decimal strings exactly as the seller sent them; they never pass through a float.
 */
export interface SupplierBalanceLine {
  /** ISO 4217, as reported. */
  currency: string;
  /** Usable amount, including granted and topped-up money. May be negative where the seller allows debt. */
  total: string;
  granted: string | null;
  toppedUp: string | null;
}

export interface SupplierBalanceReport {
  source: 'supplier';
  reportedAt: string;
  /** The seller's own "can call the API" flag, when it gives one. */
  available: boolean | null;
  balances: SupplierBalanceLine[];
}

// ---------- 5. Adapter additions ----------

export interface ProfileAdapterCapabilities extends SupplyAdapterCapabilities {
  balanceReport: boolean;
  streaming: boolean;
  overage: OverageBehaviour;
  supplierHardStopAvailable: boolean;
}

/**
 * What a profile-driven supply adapter adds to SupplySourceAdapter. The capabilities depend on the
 * connection's profile, so they are asked with the context.
 */
export interface ProfileSupplyFunctions {
  capabilitiesFor(ctx: UpstreamContext): ProfileAdapterCapabilities;
  checkConnection(ctx: UpstreamContext): Promise<ConnectionCheckResult>;
  balanceSnapshot(ctx: UpstreamContext): Promise<Supported<SupplierBalanceReport>>;
  quotaSnapshot(ctx: UpstreamContext): Promise<Supported<SupplierQuotaReport>>;
}

// ---------- 6. Bundle and overage ----------

/**
 * Why a bundle or fixed connection may not be activated as bundle-only. Empty = safe.
 * The route is never called "safe for bundle-only" while one of these stands.
 */
export const OVERAGE_CONTROL_GAPS = [
  /** The seller charges beyond the bundle and documents no way to stop that. */
  'NO_SUPPLIER_HARD_STOP',
  /** No quota definition bounds the bundle, so MuxAI cannot stop before it is used up. */
  'NO_BOUNDING_QUOTA',
  /** The bounding quota lets requests through on a stale snapshot. */
  'STALE_SNAPSHOT_ALLOWED',
  /** The agreement does not state that the credential is used through MuxAI only. */
  'NOT_EXCLUSIVE_USE',
  /** The seller reports no usage, so MuxAI's own count is the only evidence. */
  'NO_SUPPLIER_USAGE_REPORT',
  /**
   * The seller charges beyond a limit and no metered rate is on file, so no worst case can be held
   * on a cap. Confirming the seller's stop does not help: the rate must be entered.
   */
  'NO_OVERFLOW_RATE',
] as const;
export type OverageControlGap = (typeof OVERAGE_CONTROL_GAPS)[number];

/** How a request's usage divides between prepaid capacity and metered overflow. */
export const OVERAGE_SPLITS = ['NONE', 'KNOWN', 'UNKNOWN'] as const;
/** NONE: all prepaid. KNOWN: the overflow part is known. UNKNOWN: flagged for reconciliation. */
export type OverageSplit = (typeof OVERAGE_SPLITS)[number];
