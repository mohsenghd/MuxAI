// Cross-domain ports other than billing and gateway, plus the DI tokens for every port.
// A domain reads only its own tables; anything else comes through one of these.
import type { NanoUsd } from './money.ts';
import type { Principal, WorkspaceRole } from './principal.ts';
import type {
  AgreementStatus,
  QuotaScope,
  SupplyAccountState,
  SupplyFailureClass,
} from './supply.ts';

// ---------- DI tokens (NestJS injection tokens) ----------
export const BILLING_PORT = Symbol.for('muxai.BillingPort');
export const ENTITLEMENT_PORT = Symbol.for('muxai.EntitlementPort');
export const PRICING_PORT = Symbol.for('muxai.PricingPort');
export const GATEWAY_CLIENT = Symbol.for('muxai.GatewayClient');
export const RATE_LIMIT_PORT = Symbol.for('muxai.RateLimitPort');
export const GATEWAY_DISPATCH = Symbol.for('muxai.GatewayDispatchPort');
export const ROUTE_COST_PORT = Symbol.for('muxai.RouteCostPort');
export const DIRECTORY_PORT = Symbol.for('muxai.DirectoryPort');
export const ACCESS_PORT = Symbol.for('muxai.AccessPort');
export const AUDIT_PORT = Symbol.for('muxai.AuditPort');
export const NOTIFICATION_PORT = Symbol.for('muxai.NotificationPort');
export const STORAGE_PORT = Symbol.for('muxai.StoragePort');
export const EVENT_BUS = Symbol.for('muxai.EventBus');
export const CLOCK = Symbol.for('muxai.Clock');

// ---------- Clock ----------
/** Inject instead of calling Date.now() so tests can move time (periods, windows, expiry). */
export interface Clock {
  now(): Date;
}

// ---------- Directory (identity domain, ORION) ----------
export interface WorkspaceSummary {
  id: string;
  name: string;
  type: 'ORGANIZATION' | 'PERSONAL';
  status: 'ACTIVE' | 'SUSPENDED';
  isReseller: boolean;
  /** Parent reseller workspace, if this is a reseller's customer. */
  resellerWorkspaceId: string | null;
  createdAt: string;
}
export interface UserSummary {
  id: string;
  email: string;
  name: string;
}
export interface MemberSummary extends UserSummary {
  role: WorkspaceRole;
  status: 'ACTIVE' | 'SUSPENDED';
}

export interface DirectoryPort {
  getWorkspace(workspaceId: string): Promise<WorkspaceSummary | null>;
  getWorkspaces(workspaceIds: string[]): Promise<WorkspaceSummary[]>;
  listAllWorkspaces(): Promise<WorkspaceSummary[]>; // operator reports only
  listResellerCustomers(resellerWorkspaceId: string): Promise<WorkspaceSummary[]>;
  getUsers(userIds: string[]): Promise<UserSummary[]>;
  listMembers(workspaceId: string): Promise<MemberSummary[]>;
  /** True when the user is an ACTIVE member of the workspace. */
  isActiveMember(workspaceId: string, userId: string): Promise<boolean>;
  getApiKeyNames(workspaceId: string, apiKeyIds: string[]): Promise<Map<string, string>>;
  /**
   * True when the key exists in the workspace and is neither revoked nor expired now. For work that
   * runs long after the key was authenticated (batches); request authentication does not use it.
   */
  isApiKeyActive(workspaceId: string, apiKeyId: string): Promise<boolean>;
  /**
   * Hard spending cap configured on an API key (configuration lives with the key; billing keeps
   * the consumed/reserved counters and enforces it inside the reservation). `null` = no cap.
   */
  getApiKeySpendingLimit(workspaceId: string, apiKeyId: string): Promise<NanoUsd | null>;
}

// ---------- Access policy (identity domain, ORION) ----------
export interface ModelAccess {
  /** `null` = no restriction from workspace, member or API key settings. */
  allowedModels: string[] | null;
}
export interface AccessPort {
  /** Combined workspace + member + API key model restrictions for this principal. */
  getModelAccess(principal: Principal): Promise<ModelAccess>;
}

// ---------- Audit (identity domain, ORION) ----------
export interface AuditEntry {
  /** `null` for system actions (jobs). */
  principal: Principal | null;
  workspaceId: string | null;
  action: string; // e.g. 'payment.approved', 'apikey.revoked', 'pricing.updated'
  targetType: string;
  targetId: string | null;
  /** Never put secrets, prompts or credentials here. */
  metadata?: Record<string, unknown>;
}
export interface AuditWriteOptions {
  /**
   * The caller's open database transaction (the Prisma transaction client), passed through
   * opaquely. When given, the entry is written inside it, so the action and its audit trail
   * commit or roll back together. Without it the entry is written on its own connection: call
   * it only after the business transaction has committed.
   */
  transaction?: unknown;
}
export interface AuditPort {
  record(entry: AuditEntry, options?: AuditWriteOptions): Promise<void>;
}

// ---------- Notifications (identity domain, ORION) ----------
export interface NotificationInput {
  workspaceId: string;
  /** `null` = every admin of the workspace. */
  userId: string | null;
  kind: string; // e.g. 'payment.approved', 'wallet.low_balance', 'allowance.threshold'
  /** Parameters for the localized message. No secrets. */
  params?: Record<string, string | number>;
  /** Same dedupeKey is delivered once. */
  dedupeKey?: string;
}
export interface NotificationPort {
  notify(input: NotificationInput): Promise<void>;
}

// ---------- Storage ----------
export type StorageArea = 'documents' | 'media' | 'payments' | 'exports';
export interface StorageKey {
  workspaceId: string;
  area: StorageArea;
  /** Original file name; the stored name is random. */
  name: string;
}
export interface StoredObjectRef {
  workspaceId: string;
  area: StorageArea;
  objectId: string;
}
export interface StoredObject extends StoredObjectRef {
  contentType: string;
  size: number;
  originalName: string;
}
export interface StoragePort {
  put(
    key: StorageKey,
    body: Uint8Array | NodeJS.ReadableStream,
    meta: { contentType: string },
  ): Promise<StoredObject>;
  /** Throws AppError.notFound when the principal's workspace does not own the object. */
  get(ref: StoredObjectRef, principal: Principal): Promise<NodeJS.ReadableStream>;
  delete(ref: StoredObjectRef, principal: Principal): Promise<void>;
  /** For jobs acting on behalf of a workspace (ingestion, media). */
  getForWorkspace(ref: StoredObjectRef, workspaceId: string): Promise<NodeJS.ReadableStream>;
}

// ---------- Domain events (in-process, after commit; notifications only) ----------
export type DomainEvent =
  | { type: 'payment.approved'; workspaceId: string; paymentId: string }
  | { type: 'payment.rejected'; workspaceId: string; paymentId: string }
  | { type: 'wallet.low_balance'; workspaceId: string; thresholdPercent: number }
  | { type: 'subscription.activated'; workspaceId: string; subscriptionId: string }
  | { type: 'subscription.expired'; workspaceId: string; subscriptionId: string }
  | { type: 'apikey.revoked'; workspaceId: string; apiKeyId: string }
  | { type: 'member.suspended'; workspaceId: string; userId: string }
  | { type: 'member.removed'; workspaceId: string; userId: string }
  | { type: 'workspace.created'; workspaceId: string }
  | { type: 'workspace.suspended'; workspaceId: string }
  | { type: 'workspace.deleted'; workspaceId: string }
  | { type: 'user.deleted'; userId: string }
  // providerName and occurredAt (ISO; the start of the episode or the time of the check) let a
  // subscriber name the provider and build a stable idempotency key without reading gateway tables.
  | {
      type: 'provider.health_changed';
      providerId: string;
      providerName: string;
      healthy: boolean;
      occurredAt: string;
    }
  | { type: 'provider.low_balance'; providerId: string; providerName: string; occurredAt: string }
  // Supply (Phase 2). Operator-facing only: none of these is ever delivered to a customer.
  | {
      type: 'supply.account_state_changed';
      accountId: string;
      from: SupplyAccountState;
      to: SupplyAccountState;
      occurredAt: string;
    }
  | {
      type: 'supply.quota_exhausted';
      accountId: string;
      definitionId: string;
      scope: QuotaScope;
      resetsAt: string | null;
      occurredAt: string;
    }
  | {
      type: 'supply.expiring';
      accountId: string;
      termId: string;
      daysLeft: number;
      expiresAt: string;
    }
  | { type: 'supply.expired'; accountId: string; termId: string; expiredAt: string }
  | {
      type: 'supply.incident_opened';
      incidentId: string;
      accountId: string | null;
      failureClass: SupplyFailureClass;
      occurredAt: string;
    }
  | {
      type: 'supply.agreement_status_changed';
      agreementId: string;
      from: AgreementStatus;
      to: AgreementStatus;
      occurredAt: string;
    }
  | {
      type: 'supply.margin_breach';
      accountId: string;
      modelId: string;
      costRateId: string;
      /** WARNING = inside the configured warning margin, still routed. Absent = BREACH. */
      severity?: 'BREACH' | 'WARNING';
      occurredAt: string;
    }
  /**
   * A new term changed the landed cost of an account, or a new bundle was recorded (its size is
   * not known to the system): what became of its planning rates (0.2.11, 0.3.5).
   * One event per outcome that occurred. REPUBLISHED = derived rates were recomputed at the new
   * cost from the previous allowance (wrong if the plan or the term length changed: review).
   * STATED_KEPT = a rate stated by an operator was left as it is. NO_RATE = no derived rate
   * follows (for example a free term): models without a stated rate answer cost_unknown until a
   * rate is published. Published in process after the commit: a crash in between loses the event,
   * the audit log and the rate list still show what happened.
   */
  | {
      type: 'supply.rates_after_term';
      accountId: string;
      termId: string;
      outcome: 'REPUBLISHED' | 'STATED_KEPT' | 'NO_RATE';
      occurredAt: string;
    }
  /**
   * A usage reconciliation found the seller's figure and MuxAI's count apart by more than the
   * definition's tolerance. `adopted` = the seller's figure replaced the count (0.3.4).
   */
  | {
      type: 'supply.usage_difference';
      accountId: string;
      definitionId: string;
      reconciliationId: string;
      adopted: boolean;
      occurredAt: string;
    }
  /** A seller balance fell below the operator's threshold for that currency (0.3.4). */
  | {
      type: 'supply.balance_low';
      accountId: string;
      currency: string;
      occurredAt: string;
    }
  /** For platform operators: the Toman exchange rate is about to expire or has expired. */
  | {
      type: 'billing.exchange_rate_expiring';
      /** `null` = the rate was never dated. */
      expiresAt: string | null;
      expired: boolean;
      occurredAt: string;
    }
  /**
   * For platform operators: something only an operator can resolve is waiting. `customer` =
   * everything on the operator's two reconciliation lists: customer holds of requests whose outcome
   * is unknown (reservation state RECONCILE), and usage whose hold is closed but whose charge or
   * supplier cost is still open. `capacity` = supplier capacity reservations in RECONCILE.
   * Published by the sweeper of each side on every run while any are waiting; the consumer
   * announces it once a day (UTC) per side.
   */
  | {
      type: 'holds.waiting_for_operator';
      side: 'customer' | 'capacity';
      count: number;
      /**
       * When the oldest of them was parked. For a customer hold parked by the sweep it is the
       * hold's expiry, up to a sweep interval (or the worker's downtime) before the parking. For
       * usage that waits without a hold it is when the usage was recorded.
       */
      oldestSince: string;
      occurredAt: string;
    };

export type DomainEventType = DomainEvent['type'];

/** Consumers must be idempotent. No financial state depends on delivery. */
export interface EventBus {
  publish(event: DomainEvent): void;
  subscribe<T extends DomainEventType>(
    type: T,
    handler: (event: Extract<DomainEvent, { type: T }>) => void | Promise<void>,
  ): void;
}
