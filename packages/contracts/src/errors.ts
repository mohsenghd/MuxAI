// Canonical error model. The inbound layer maps GatewayError to each dialect's envelope.

export const GATEWAY_ERROR_HTTP_STATUS = {
  invalid_api_key: 401,
  permission_denied: 403,
  model_not_found: 404,
  capability_unsupported: 400,
  invalid_request: 400,
  insufficient_credit: 402,
  allowance_exhausted: 402,
  limit_exceeded: 429,
  no_eligible_route: 503,
  upstream_error: 502,
  upstream_timeout: 504,
  provider_not_configured: 503,
  service_unavailable: 503,
  internal_error: 500,
} as const;

export type GatewayErrorCode = keyof typeof GATEWAY_ERROR_HTTP_STATUS;

export interface GatewayErrorDetails {
  /** limit_exceeded */
  scope?: 'workspace' | 'member' | 'api_key' | 'model' | 'plan';
  window?: string;
  limit?: number;
  current?: number;
  /** ISO timestamp when the caller may retry (limits) or when the allowance resets. */
  resetAt?: string;
  retryAfterSeconds?: number;
  /** capability_unsupported */
  capability?: string;
  [key: string]: unknown;
}

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly details: GatewayErrorDetails;
  constructor(code: GatewayErrorCode, message: string, details: GatewayErrorDetails = {}) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.details = details;
  }
  get httpStatus(): number {
    return GATEWAY_ERROR_HTTP_STATUS[this.code];
  }
}

export const BILLING_ERROR_CODES = [
  'INSUFFICIENT_CREDIT',
  'BUDGET_EXCEEDED',
  'SPENDING_CAP_REACHED',
  'ALLOWANCE_EXHAUSTED',
  'NO_ACTIVE_SUBSCRIPTION',
  'MODEL_NOT_PRICED',
  'MODEL_NOT_IN_PLAN',
  'WORKSPACE_SUSPENDED',
  'RESERVATION_NOT_FOUND',
] as const;
export type BillingErrorCode = (typeof BILLING_ERROR_CODES)[number];

export interface BillingErrorDetails {
  scope?: 'workspace' | 'member' | 'api_key';
  resetAt?: string;
  [key: string]: unknown;
}

export class BillingError extends Error {
  readonly code: BillingErrorCode;
  readonly details: BillingErrorDetails;
  constructor(code: BillingErrorCode, message: string, details: BillingErrorDetails = {}) {
    super(message);
    this.name = 'BillingError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Application error for the session-authenticated `/api` surface.
 * Rendered as `{ error: { code, message, details? } }` with the given HTTP status.
 * `code` is a stable SCREAMING_SNAKE key; the web app localizes it.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
  static badRequest(code: string, message: string, details?: Record<string, unknown>): AppError {
    return new AppError(400, code, message, details);
  }
  static unauthenticated(message = 'Authentication required'): AppError {
    return new AppError(401, 'UNAUTHENTICATED', message);
  }
  static forbidden(message = 'Not allowed'): AppError {
    return new AppError(403, 'FORBIDDEN', message);
  }
  /** Use for missing AND for cross-workspace resources: never reveal existence. */
  static notFound(message = 'Not found'): AppError {
    return new AppError(404, 'NOT_FOUND', message);
  }
  static conflict(code: string, message: string, details?: Record<string, unknown>): AppError {
    return new AppError(409, code, message, details);
  }
}
