// What every supply source has in common: how a failure is classified when the supplier's protocol
// says no more than HTTP does, and how to recognise an adapter with supply functions.
import type { ProviderAdapter, SupplyFailureClass, SupplySourceAdapter } from '@muxai/contracts';
import { toUpstreamError } from '../errors.ts';
import type { UpstreamError } from '../errors.ts';

/** `validateConnection` of our own adapters also says why it failed. */
export interface ConnectionCheck {
  ok: boolean;
  /** Sanitized; never the supplier's text or a credential. */
  detail?: string;
  failureClass?: SupplyFailureClass;
}

export function isSupplySourceAdapter(
  adapter: ProviderAdapter | undefined,
): adapter is SupplySourceAdapter {
  return adapter !== undefined && 'classifyFailure' in adapter && 'validateConnection' in adapter;
}

/**
 * Classification by HTTP status. 403 counts as a policy restriction, the cautious reading: the
 * supplier refused this account, so nothing else under the same agreement is tried.
 */
export function classifyByStatus(error: unknown): SupplyFailureClass {
  const failure = toUpstreamError(error);
  if (failure.failureClass) return failure.failureClass;
  switch (failure.answeredStatus) {
    case 401:
      return 'AUTHENTICATION';
    case 402:
      return 'SUBSCRIPTION_EXPIRED';
    case 403:
      return 'POLICY_RESTRICTION';
    case 404:
      return 'UNSUPPORTED_MODEL';
    case 429:
      return 'CAPACITY_UNAVAILABLE';
    default:
  }
  if (failure.code === 'provider_not_configured') return 'INVALID_CONFIGURATION';
  if (failure.code === 'upstream_timeout') return 'NETWORK_TIMEOUT';
  return 'TEMPORARY_UPSTREAM';
}

/** `null` when the customer's request is at fault: that says nothing about the source. */
export function classifyAttemptFailure(
  adapter: ProviderAdapter,
  failure: UpstreamError,
): SupplyFailureClass | null {
  if (failure.code === 'invalid_request' || failure.code === 'capability_unsupported') return null;
  return isSupplySourceAdapter(adapter)
    ? adapter.classifyFailure(failure)
    : classifyByStatus(failure);
}
