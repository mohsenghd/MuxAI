// Billing ports. Implemented by the billing domain (TERRA); consumed by gateway and studio.
import type { NanoUsd } from './money.ts';
import type { Principal } from './principal.ts';
import type { NormalizedUsage } from './usage.ts';
import type { RouteAttempt } from './gateway.ts';

export type Funding = 'wallet' | 'subscription';

/** Integer nUSD per 1,000,000 tokens unless stated otherwise. */
export interface UnitPrices {
  input: NanoUsd;
  cachedInput: NanoUsd;
  cacheWrite: NanoUsd;
  output: NanoUsd;
  perImage?: NanoUsd;
  perAudioSecond?: NanoUsd;
  perVideoSecond?: NanoUsd;
  perRequest?: NanoUsd;
}

export interface UsageEstimate {
  inputTokens: number;
  maxOutputTokens: number;
  images?: number;
  audioSeconds?: number;
  videoSeconds?: number;
}

export interface AuthorizeInput {
  principal: Principal;
  funding: Funding;
  /** MuxAI model ID as requested by the customer. */
  modelId: string;
  /** Unique per logical request; the idempotency key of the reservation. */
  requestId: string;
  estimate: UsageEstimate;
  /** Where the request came from, for usage reports. */
  surface?: 'api' | 'studio_chat' | 'studio_playground' | 'studio_compare' | 'studio_assistant' | 'studio_media' | 'batch';
}

export interface Authorization {
  reservationId: string;
  reserved: NanoUsd;
  priceVersionId: string;
  /** Customer unit prices the reservation was authorized at (for display/estimates only). */
  unitPrices: UnitPrices;
  /**
   * Margin guard: a route whose landed unit cost exceeds any of these is ineligible.
   * `null` means no guard applies to that request.
   */
  maxLandedUnitCosts: UnitPrices | null;
}

export interface SettleInput {
  reservationId: string;
  usage: NormalizedUsage;
  /** Every upstream attempt, including failed ones. */
  attempts: RouteAttempt[];
  outcome: 'completed' | 'partial' | 'failed';
}

export interface Settlement {
  charged: NanoUsd;
  released: NanoUsd;
  usageRecordId: string;
  reconciliation: 'none' | 'pending';
}

export interface BillingPort {
  /** Validates budgets, caps and balance, then reserves atomically. Throws BillingError. */
  authorize(input: AuthorizeInput): Promise<Authorization>;
  /** Idempotent per reservation: a repeated call returns the stored result. */
  settle(input: SettleInput): Promise<Settlement>;
  /** Idempotent. Releases a HELD reservation in full. */
  release(reservationId: string, reason: string): Promise<void>;
  /** No side effects. Maximum cost that `authorize` would reserve. */
  estimateCost(input: Omit<AuthorizeInput, 'requestId'>): Promise<NanoUsd>;
  /** Wallet credit by workspace. A workspace without a wallet is reported as zero. No side effects. */
  getWorkspaceCredit(workspaceIds: string[]): Promise<Map<string, WorkspaceCredit>>;
  /**
   * Locks and closes the wallet inside the caller's transaction and returns what is left in it.
   * Moves no money. Idempotent: an already closed wallet returns its current credit. A rollback of
   * the caller's transaction leaves the wallet open. A workspace without a wallet returns zero.
   * `transaction` is the caller's Prisma transaction client, as for AuditPort.record.
   */
  closeWallet(workspaceId: string, options: { transaction: unknown }): Promise<WorkspaceCredit>;
}

export interface WorkspaceCredit {
  available: NanoUsd;
  reserved: NanoUsd;
}

export interface AllowanceInfo {
  subscriptionId: string;
  seatId: string;
  planName: string;
  limit: NanoUsd;
  consumed: NanoUsd;
  reserved: NanoUsd;
  remaining: NanoUsd;
  /** ISO timestamp of the next usage-period reset. */
  resetAt: string;
  /** ISO timestamp when the subscription ends. */
  expiresAt: string;
  /** `null` = every model is allowed by the plan. */
  allowedModels: string[] | null;
  /** Plan-level rate limits; enforced by the gateway's RateLimitPort. */
  rateLimits: PlanRateLimit[];
  /**
   * Studio features of the plan, from PLAN_TOOLS. Chat, playground and model comparison belong to
   * every plan. Stored values outside the vocabulary grant nothing.
   */
  tools: string[];
}

/** The Studio features a plan can include beyond chat, playground and model comparison. */
export const PLAN_TOOLS = ['assistants', 'knowledge', 'image', 'audio', 'video'] as const;
export type PlanTool = (typeof PLAN_TOOLS)[number];

export interface PlanRateLimit {
  window: RateLimitWindow;
  maxRequests: number | null;
  maxTokens: number | null;
}

export const RATE_LIMIT_WINDOWS = ['1m', '5m', '1h', '1d', '7d', '30d'] as const;
export type RateLimitWindow = (typeof RATE_LIMIT_WINDOWS)[number];

/**
 * Subscription allowance. Same authorize/settle/release shape as BillingPort.
 * `BillingPort.authorize` with `funding: 'subscription'` delegates here and never
 * falls back to the wallet.
 */
export interface EntitlementPort {
  authorize(input: AuthorizeInput): Promise<Authorization>;
  settle(input: SettleInput): Promise<Settlement>;
  release(reservationId: string, reason: string): Promise<void>;
  /** `null` when the principal has no active seat. */
  getAllowance(principal: Principal): Promise<AllowanceInfo | null>;
}

/** Customer-facing prices for model listings. Never exposes cost or margin. */
export interface PricingPort {
  /** Resolved customer unit prices per model for this principal's workspace; missing = not priced. */
  getCustomerPrices(principal: Principal, modelIds: string[]): Promise<Map<string, UnitPrices>>;
}
