import { GatewayError } from '@muxai/contracts';
import type {
  GatewayErrorCode,
  GatewayErrorDetails,
  NormalizedUsage,
  QuotaSignal,
  RouteAttempt,
  SupplyFailureClass,
} from '@muxai/contracts';

export interface UpstreamErrorOptions {
  /** Classification stored on the attempt record. */
  attemptResult?: Exclude<RouteAttempt['result'], 'success'>;
  /** false only when the request provably never left the gateway. */
  reachedProvider?: boolean;
  /** Another route may be tried, provided nothing has been sent to the client. */
  failover?: boolean;
  /** Sanitized and safe for logs. Never the upstream body or message. */
  detail?: string;
  retryAfterSeconds?: number;
  /** false when the failure says nothing about the route's reliability. */
  affectsHealth?: boolean;
  /**
   * What the provider bills for the cancelled call, only when the adapter knows it (the vendor's
   * documentation or its answer says so). Absent = unknown: the hold waits for review.
   */
  knownUsage?: NormalizedUsage;
  /** Status of the supplier's own error answer; absent when the supplier did not answer. */
  answeredStatus?: number;
  /** What the supplier said, when its protocol says so precisely. Set by supply adapters. */
  failureClass?: SupplyFailureClass;
  quotaSignal?: QuotaSignal;
  cause?: unknown;
}

/**
 * Failure of one upstream attempt. `message` and `details` are customer-safe; `detail` is for
 * operators only and must already be sanitized by the adapter.
 */
export class UpstreamError extends GatewayError {
  readonly attemptResult: Exclude<RouteAttempt['result'], 'success'>;
  readonly reachedProvider: boolean;
  readonly failover: boolean;
  readonly detail: string | undefined;
  readonly affectsHealth: boolean;
  readonly knownUsage: NormalizedUsage | null;
  readonly answeredStatus: number | null;
  readonly failureClass: SupplyFailureClass | null;
  readonly quotaSignal: QuotaSignal | null;

  constructor(code: GatewayErrorCode, message: string, options: UpstreamErrorOptions = {}) {
    const details: GatewayErrorDetails = {};
    if (options.retryAfterSeconds !== undefined)
      details.retryAfterSeconds = options.retryAfterSeconds;
    super(code, message, details);
    this.name = 'UpstreamError';
    this.attemptResult = options.attemptResult ?? 'error';
    this.reachedProvider = options.reachedProvider ?? true;
    this.failover = options.failover ?? true;
    this.detail = options.detail;
    this.affectsHealth = options.affectsHealth ?? this.failover;
    this.knownUsage = options.knownUsage ?? null;
    this.answeredStatus = options.answeredStatus ?? null;
    this.failureClass = options.failureClass ?? null;
    this.quotaSignal = options.quotaSignal ?? null;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function toUpstreamError(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (error instanceof GatewayError) {
    return new UpstreamError(error.code, error.message, { cause: error });
  }
  return new UpstreamError('upstream_error', 'The model provider returned an error.', {
    cause: error,
  });
}

/** Plain error for the customer: drops operator detail and the cause chain. */
export function toCustomerError(error: UpstreamError): GatewayError {
  return new GatewayError(error.code, error.message, { ...error.details });
}

export const IDEMPOTENCY_REFUSALS = {
  /** The first request with this key has not finished. */
  idempotency_request_in_progress: 409,
  /** It has finished, or was cut off. It is not run again, and its answer is not stored. */
  idempotency_request_completed: 409,
  /** The key belongs to a different request of the workspace. */
  idempotency_key_reused: 422,
} as const;
export type IdempotencyRefusal = keyof typeof IDEMPOTENCY_REFUSALS;

/** A repeated `Idempotency-Key`. Nothing was held, reserved or sent for this request. */
export class IdempotencyError extends GatewayError {
  readonly refusal: IdempotencyRefusal;
  /** What is known about the first request; response headers of every dialect. */
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    refusal: IdempotencyRefusal,
    message: string,
    headers: Readonly<Record<string, string>> = {},
  ) {
    super('invalid_request', message, {
      param: 'Idempotency-Key',
      ...(refusal === 'idempotency_request_in_progress'
        ? { retryAfterSeconds: 1 }
        : { retryable: false }),
    });
    this.name = 'IdempotencyError';
    this.refusal = refusal;
    this.headers = headers;
  }
  override get httpStatus(): number {
    return IDEMPOTENCY_REFUSALS[this.refusal];
  }
}
