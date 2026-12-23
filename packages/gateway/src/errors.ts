import { GatewayError } from '@muxai/contracts';
import type { GatewayErrorCode, GatewayErrorDetails, RouteAttempt } from '@muxai/contracts';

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

/** The gateway itself cannot serve right now (for example, limits cannot be verified). HTTP 503. */
export class ServiceUnavailableError extends GatewayError {
  constructor(message: string, retryAfterSeconds = 5) {
    super('internal_error', message, { retryAfterSeconds });
    this.name = 'ServiceUnavailableError';
  }
  override get httpStatus(): number {
    return 503;
  }
}

/** Plain error for the customer: drops operator detail and the cause chain. */
export function toCustomerError(error: UpstreamError): GatewayError {
  return new GatewayError(error.code, error.message, { ...error.details });
}
