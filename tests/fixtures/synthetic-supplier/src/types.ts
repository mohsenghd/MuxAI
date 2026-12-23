// Wire and control-plane shapes of the SYNTHETIC supplier (S04 section 6). Nothing here
// describes a real supplier.

export const SYNTHETIC_HEADER = 'x-muxai-synthetic';
export const DEFAULT_CONTROL_TOKEN = 'synthetic-control-local-only';

export type WindowUnit = 'REQUESTS' | 'TOKENS_TOTAL' | 'TOKENS_INPUT' | 'TOKENS_OUTPUT';
export type WindowKind = 'FIXED' | 'ROLLING';

export interface WindowSpec {
  /** The supplier's name for the window; unique across an account and its group. */
  key: string;
  unit: WindowUnit;
  allowance: number;
  kind: WindowKind;
  sizeSeconds: number;
  /** FIXED only: a boundary of the window (ISO). Default: the Unix epoch. */
  anchor?: string;
  /** Limits this model only. Default: every model. */
  model?: string;
}

export interface GroupSpec {
  id: string;
  windows?: WindowSpec[];
  concurrency?: number;
}

export interface CostSpec {
  termPrice: string;
  currency: string;
  termDays?: number;
  incrementalPerMillionTokens?: string;
}

export interface AccountSpec {
  id: string;
  /** Letters, digits and "-". Default: random. */
  secret?: string;
  plan?: string;
  /** ISO time; omitted = never expires. */
  expiresAt?: string | null;
  groupId?: string;
  windows?: WindowSpec[];
  concurrency?: number;
  /** Allowed models; omitted = every `synthetic-*` model. */
  models?: string[];
  /** true = responses carry no usage. */
  estimatedOnly?: boolean;
  /** false = the usage endpoint answers 404. Default true. */
  usageReport?: boolean;
  /** true = reports state `allowance: null`. */
  hideAllowance?: boolean;
  /** Natural output length in tokens. Default: the length of the standard notice. */
  responseTokens?: number;
  cost?: CostSpec;
}

export interface AccountsRequest {
  groups?: GroupSpec[];
  accounts?: AccountSpec[];
}

export interface CreatedAccount {
  id: string;
  apiKey: string;
  plan: string;
  expiresAt: string | null;
  groupId: string | null;
}

/** Replaces the whole fault set of its target; a body without any fault clears it. */
export interface FaultSpec {
  /** Omitted or null = global (every account). An account's own fault set wins over global. */
  accountId?: string | null;
  /** Added before every `/v1` answer of the target. */
  latencyMs?: { min: number; max: number };
  /** Pause between streamed tokens. */
  chunkDelayMs?: number;
  /** Fraction (0..1) of chat requests answered 503, spread evenly (not random). */
  errorRate?: number;
  /** Chat answers this status (500..599). */
  serverError?: number;
  /** Chat answers 429. */
  rateLimit?: { scope?: 'account' | 'group'; resetSeconds?: number };
  /** Every `/v1` call answers 401. */
  authFailure?: boolean;
  /** Chat and usage answer 403 `policy_restricted`. */
  policyRestriction?: boolean;
  /** The connection is destroyed after this many output tokens. */
  midStreamCut?: { afterTokens: number };
  /** Usage reports lag this far behind the supplier's clock (delayed reconciliation). */
  usageReportDelayMs?: number;
  /** The usage endpoint answers 503. */
  usageReportOutage?: boolean;
  /** serverError, rateLimit, midStreamCut: apply to this many chat requests, then stop. */
  times?: number;
}

export interface ClockRequest {
  /** Set the supplier clock (ISO). */
  now?: string;
  /** With `now`: stay at that instant (default true) or keep running from it. */
  frozen?: boolean;
  advanceMs?: number;
  advanceSeconds?: number;
  /** Return to the real clock. */
  reset?: boolean;
}

export interface UsageWindowWire {
  key: string;
  unit: WindowUnit;
  allowance: string | null;
  consumed: string;
  resetsAt: string | null;
  shared: boolean;
  model?: string;
}

export interface UsageReportWire {
  object: 'account.usage';
  synthetic: true;
  accountId: string;
  reportedAt: string;
  windows: UsageWindowWire[];
}

export interface AccountWire {
  object: 'account';
  synthetic: true;
  id: string;
  plan: string;
  expiresAt: string | null;
  state: 'active' | 'expired' | 'restricted';
  models: string[] | null;
  cost: CostSpec | null;
}

export interface WindowStateWire {
  key: string;
  unit: WindowUnit;
  kind: WindowKind;
  allowance: number;
  consumed: number;
  /** Highest `consumed` ever observed in one window instance. Never above the allowance. */
  peak: number;
  resetsAt: string | null;
  model: string | null;
}

export interface CountersWire {
  accepted: number;
  rejectedQuota: number;
  rejectedConcurrency: number;
  inputTokens: number;
  outputTokens: number;
  inFlight: number;
  peakInFlight: number;
}

export interface OwnerStateWire extends CountersWire {
  id: string;
  concurrency: number | null;
  windows: WindowStateWire[];
}

export interface AccountStateWire extends OwnerStateWire {
  groupId: string | null;
  expiresAt: string | null;
}

export interface SupplierStateWire {
  synthetic: true;
  now: string;
  accounts: AccountStateWire[];
  groups: OwnerStateWire[];
  faults: FaultSpec[];
}
