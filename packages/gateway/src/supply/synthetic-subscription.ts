// Adapter of the local synthetic subscription supplier (tests/fixtures/synthetic-supplier). No model
// and no real provider is behind it. Protocol: docs/planning/phase2/S04-contracts.md section 6.
// It is registered in demo mode only, like the demo adapter, and refuses to be created otherwise.
import type {
  Supported,
  SupplierQuotaReport,
  SupplyFailureClass,
  SupplySourceAdapter,
  UpstreamContext,
} from '@muxai/contracts';
import {
  apiKeyOf,
  checkHealth,
  classify,
  MAX_JSON_BODY,
  openCall,
  parseJson,
  readLimited,
} from '../adapters/http.ts';
import type { ErrorAnswer, HttpAdapterConfig } from '../adapters/http.ts';
import { createOpenAiCompatibleAdapter } from '../adapters/openai-compatible.ts';
import { toUpstreamError, UpstreamError } from '../errors.ts';
import {
  parseSyntheticAccount,
  parseSyntheticQuota,
  syntheticQuotaSignal,
} from './parsers/synthetic.ts';
import { classifyByStatus } from './supply-adapter.ts';
import type { ConnectionCheck } from './supply-adapter.ts';

const FAILURES: ReadonlyMap<string, SupplyFailureClass> = new Map([
  ['invalid_api_key', 'AUTHENTICATION'],
  ['subscription_expired', 'SUBSCRIPTION_EXPIRED'],
  ['policy_restricted', 'POLICY_RESTRICTION'],
  ['model_not_found', 'UNSUPPORTED_MODEL'],
  ['quota_exceeded', 'QUOTA_EXHAUSTED'],
  ['concurrency_limit_exceeded', 'CAPACITY_UNAVAILABLE'],
]);

export function createSyntheticSubscriptionAdapter(
  config: Pick<HttpAdapterConfig, 'mode'>,
): SupplySourceAdapter {
  if (config.mode !== 'demo') {
    throw new Error('the synthetic subscription supplier exists in demo mode only');
  }
  const http: HttpAdapterConfig = { ...config, kind: 'synthetic_subscription', readError };
  const openAi = createOpenAiCompatibleAdapter(http);
  return {
    kind: 'synthetic_subscription',
    capabilities: () => ({
      quotaReport: true,
      accountInfo: true,
      usageInResponse: true,
      nonBillableHealthCheck: true,
    }),
    chat: (req, ctx) => openAi.chat(req, versioned(ctx)),
    healthCheck: (ctx) => checkHealth(versioned(ctx), http, '/account', authorization),
    validateConnection: (ctx) => validateConnection(versioned(ctx), http),
    quotaSnapshot: (ctx) => quotaSnapshot(versioned(ctx), http),
    classifyFailure: classifyByStatus,
  };
}

/** The operator may enter the server's address with or without the version path. */
function versioned(ctx: UpstreamContext): UpstreamContext {
  const base = ctx.baseUrl.replace(/\/+$/, '');
  return { ...ctx, baseUrl: base.endsWith('/v1') ? base : `${base}/v1` };
}

const authorization = (ctx: UpstreamContext): Record<string, string> => ({
  authorization: `Bearer ${apiKeyOf(ctx) ?? ''}`,
});

/** The error code decides; the quota headers say how far a refusal reaches. */
function readError({ status, headers }: ErrorAnswer, error: UpstreamError): UpstreamError {
  const code = error.detail?.split(' ').at(-1) ?? '';
  const quotaSignal = syntheticQuotaSignal(headers);
  // A 429 about a quota with a code we do not know is still a statement about the quota.
  const fallback = status === 429 && quotaSignal ? 'QUOTA_EXHAUSTED' : classifyByStatus(error);
  return new UpstreamError(error.code, error.message, {
    attemptResult: error.attemptResult,
    reachedProvider: error.reachedProvider,
    failover: error.failover,
    affectsHealth: error.affectsHealth,
    stoppedByUs: error.stoppedByUs,
    failureClass: FAILURES.get(code) ?? fallback,
    ...(status === null ? {} : { answeredStatus: status }),
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    ...(error.details.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.details.retryAfterSeconds }),
    ...(quotaSignal ? { quotaSignal } : {}),
  });
}

async function getJson(
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
  path: string,
): Promise<unknown> {
  const call = openCall(ctx, config);
  try {
    const response = await call.send(path, { headers: authorization(ctx) });
    return parseJson(await readLimited(response, MAX_JSON_BODY));
  } catch (error) {
    throw classify(error, call);
  }
}

async function validateConnection(
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
): Promise<ConnectionCheck> {
  try {
    const state = parseSyntheticAccount(await getJson(ctx, config, '/account'));
    if (state === 'active') return { ok: true };
    if (state === 'expired')
      return { ok: false, detail: 'subscription expired', failureClass: 'SUBSCRIPTION_EXPIRED' };
    return { ok: false, detail: 'account restricted', failureClass: 'POLICY_RESTRICTION' };
  } catch (error) {
    const failure = toUpstreamError(error);
    return {
      ok: false,
      detail: failure.detail ?? failure.code,
      failureClass: classifyByStatus(failure),
    };
  }
}

async function quotaSnapshot(
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
): Promise<Supported<SupplierQuotaReport>> {
  let body: unknown;
  try {
    body = await getJson(ctx, config, '/account/usage');
  } catch (error) {
    // This account has the report switched off: a missing capability, not a failure.
    if (error instanceof UpstreamError && error.answeredStatus === 404)
      return { supported: false, reason: 'usage_report_unavailable' };
    throw error;
  }
  return { supported: true, value: parseSyntheticQuota(body, Object.values(ctx.credentials)) };
}
