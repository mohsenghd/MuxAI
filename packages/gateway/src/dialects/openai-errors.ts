// OpenAI error envelope: { error: { message, type, param, code } }.
// Checked 2026-12-23 against https://developers.openai.com/api/docs/guides/error-codes/
// (types invalid_request_error, rate_limit_error, insufficient_quota, service_unavailable_error;
// `Retry-After` and `x-should-retry` headers). MuxAI-specific conditions keep the canonical
// gateway code in `code`.
import { BillingError, GatewayError } from '@muxai/contracts';
import type { GatewayErrorCode } from '@muxai/contracts';
import { IdempotencyError } from '../errors.ts';

export interface OpenAiErrorBody {
  error: { message: string; type: string; param: string | null; code: string | null };
}

const ERROR_TYPE: Record<GatewayErrorCode, string> = {
  invalid_api_key: 'invalid_request_error',
  permission_denied: 'invalid_request_error',
  model_not_found: 'invalid_request_error',
  capability_unsupported: 'invalid_request_error',
  invalid_request: 'invalid_request_error',
  insufficient_credit: 'insufficient_quota',
  allowance_exhausted: 'insufficient_quota',
  limit_exceeded: 'rate_limit_error',
  no_eligible_route: 'service_unavailable_error',
  provider_not_configured: 'service_unavailable_error',
  service_unavailable: 'service_unavailable_error',
  upstream_error: 'server_error',
  upstream_timeout: 'server_error',
  internal_error: 'server_error',
};

export function toOpenAiError(error: GatewayError): OpenAiErrorBody {
  const spending = isSpendingLimit(error);
  return {
    error: {
      message: error.message,
      type: spending ? 'insufficient_quota' : ERROR_TYPE[error.code],
      param: typeof error.details.param === 'string' ? error.details.param : null,
      code: spending
        ? 'spend_limit_exceeded'
        : error.code === 'limit_exceeded'
          ? 'rate_limit_exceeded'
          : error instanceof IdempotencyError
            ? error.refusal
            : error.code,
    },
  };
}

/** A budget or cap: retrying soon cannot help, unlike a request or token rate limit. */
export function isSpendingLimit(error: GatewayError): boolean {
  return (
    error.code === 'limit_exceeded' &&
    (error.details.billingCode === 'BUDGET_EXCEEDED' ||
      error.details.billingCode === 'SPENDING_CAP_REACHED')
  );
}

/**
 * The request or token limit that refused, in the header names OpenAI documents (checked 2026-12-23,
 * https://developers.openai.com/api/docs/guides/rate-limits/) plus what those cannot say. The reset
 * is left out when no window will ever have room for the request.
 */
function rateLimitHeaders(details: GatewayError['details']): Record<string, string> {
  const { metric, limit, current, scope, window, resetAt, retryAfterSeconds } = details;
  if (metric !== 'requests' && metric !== 'tokens') return {};
  if (limit === undefined || current === undefined) return {};
  return {
    [`x-ratelimit-limit-${metric}`]: String(limit),
    [`x-ratelimit-remaining-${metric}`]: String(Math.max(0, limit - current)),
    ...(retryAfterSeconds === undefined
      ? {}
      : { [`x-ratelimit-reset-${metric}`]: `${retryAfterSeconds}s` }),
    'x-muxai-limit-used': String(current),
    ...(scope === undefined ? {} : { 'x-muxai-limit-scope': scope }),
    ...(window === undefined ? {} : { 'x-muxai-limit-window': window }),
    ...(resetAt === undefined ? {} : { 'x-muxai-limit-reset-at': resetAt }),
  };
}

/** `Retry-After` and `x-should-retry` (the OpenAI and Anthropic SDKs honour both), and the limit. */
export function errorHeaders(error: GatewayError, now: Date): Record<string, string> {
  const headers = error.code === 'limit_exceeded' ? rateLimitHeaders(error.details) : {};
  const { retryAfterSeconds, resetAt } = error.details;
  let seconds = retryAfterSeconds;
  if (seconds === undefined && error.code === 'limit_exceeded' && resetAt) {
    seconds = (Date.parse(resetAt) - now.getTime()) / 1000;
  }
  if (seconds !== undefined && Number.isFinite(seconds)) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(seconds)));
  }
  if (isSpendingLimit(error) || error.details.retryable === false)
    headers['x-should-retry'] = 'false';
  return error instanceof IdempotencyError ? { ...headers, ...error.headers } : headers;
}

/** Billing refusals in gateway vocabulary. The original code is kept in `details.billingCode`. */
export function billingToGatewayError(error: BillingError): GatewayError {
  const details = { ...error.details, billingCode: error.code };
  switch (error.code) {
    case 'INSUFFICIENT_CREDIT':
      return new GatewayError(
        'insufficient_credit',
        'Insufficient credit for the maximum cost of this request.',
        details,
      );
    case 'ALLOWANCE_EXHAUSTED':
      return new GatewayError(
        'allowance_exhausted',
        'The subscription allowance for this period is exhausted.',
        details,
      );
    case 'NO_ACTIVE_SUBSCRIPTION':
      return new GatewayError(
        'allowance_exhausted',
        'No active subscription seat covers this request.',
        details,
      );
    case 'BUDGET_EXCEEDED':
      return new GatewayError(
        'limit_exceeded',
        'A spending budget would be exceeded by this request.',
        details,
      );
    case 'SPENDING_CAP_REACHED':
      return new GatewayError(
        'limit_exceeded',
        'A spending cap would be exceeded by this request.',
        details,
      );
    case 'MODEL_NOT_PRICED':
      return new GatewayError(
        'permission_denied',
        'This model is not available to this workspace.',
        details,
      );
    case 'MODEL_NOT_IN_PLAN':
      return new GatewayError(
        'permission_denied',
        'This model is not included in the subscription plan.',
        details,
      );
    case 'WORKSPACE_SUSPENDED':
      return new GatewayError('permission_denied', 'This workspace is suspended.', details);
    case 'RESERVATION_NOT_FOUND':
      return new GatewayError('internal_error', 'Internal server error.', details);
  }
}
