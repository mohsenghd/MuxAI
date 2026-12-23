// Adapter of the local synthetic subscription supplier (tests/fixtures/synthetic-supplier). No model
// and no real provider is behind it. Protocol: docs/planning/phase2/S04-contracts.md section 6.
// It is registered in demo mode only, like the demo adapter, and refuses to be created otherwise.
import { QUOTA_UNITS } from '@muxai/contracts';
import type {
  QuotaSignal,
  QuotaUnit,
  Supported,
  SupplierQuotaReport,
  SupplierQuotaWindowReport,
  SupplyFailureClass,
  SupplySourceAdapter,
  UpstreamContext,
} from '@muxai/contracts';
import {
  apiKeyOf,
  checkHealth,
  classify,
  count,
  isRecord,
  malformed,
  MAX_JSON_BODY,
  openCall,
  parseJson,
  readLimited,
} from '../adapters/http.ts';
import type { HttpAdapterConfig } from '../adapters/http.ts';
import { createOpenAiCompatibleAdapter } from '../adapters/openai-compatible.ts';
import { toUpstreamError, UpstreamError } from '../errors.ts';
import { carriesSecret } from '../secrets.ts';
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
function readError(response: Response, error: UpstreamError): UpstreamError {
  const code = error.detail?.split(' ').at(-1) ?? '';
  const quotaSignal = signalOf(response.headers);
  // A 429 about a quota with a code we do not know is still a statement about the quota.
  const fallback =
    response.status === 429 && quotaSignal ? 'QUOTA_EXHAUSTED' : classifyByStatus(error);
  return new UpstreamError(error.code, error.message, {
    attemptResult: error.attemptResult,
    reachedProvider: error.reachedProvider,
    failover: error.failover,
    affectsHealth: error.affectsHealth,
    stoppedByUs: error.stoppedByUs,
    failureClass: FAILURES.get(code) ?? fallback,
    answeredStatus: response.status,
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    ...(error.details.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.details.retryAfterSeconds }),
    ...(quotaSignal ? { quotaSignal } : {}),
  });
}

function signalOf(headers: Headers): QuotaSignal | null {
  const scope = headers.get('x-quota-scope');
  if (scope !== 'account' && scope !== 'group') return null;
  const key = decoded(headers.get('x-quota-key'));
  return {
    scope,
    resetsAt: isoOrNull(headers.get('x-quota-reset')),
    ...(key ? { key } : {}),
  };
}

function decoded(value: string | null): string | null {
  try {
    return value === null ? null : decodeURIComponent(value);
  } catch {
    return null;
  }
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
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
    const account = await getJson(ctx, config, '/account');
    const state = isRecord(account) ? account.state : null;
    if (state === 'active') return { ok: true };
    if (state === 'expired')
      return { ok: false, detail: 'subscription expired', failureClass: 'SUBSCRIPTION_EXPIRED' };
    if (state === 'restricted')
      return { ok: false, detail: 'account restricted', failureClass: 'POLICY_RESTRICTION' };
    throw malformed('account without a known state');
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
  const reportedAt = isRecord(body) ? isoOrNull(body.reportedAt) : null;
  if (!isRecord(body) || !Array.isArray(body.windows) || reportedAt === null)
    throw malformed('usage report without windows');
  return {
    supported: true,
    value: {
      source: 'supplier',
      reportedAt,
      windows: (body.windows as unknown[]).map((raw) => windowOf(raw, ctx)),
    },
  };
}

/** A report that cannot be read exactly is refused as a whole: half a quota would mislead. */
function windowOf(raw: unknown, ctx: UpstreamContext): SupplierQuotaWindowReport {
  if (!isRecord(raw) || typeof raw.key !== 'string' || !isUnit(raw.unit))
    throw malformed('usage window without key or unit');
  const model = typeof raw.model === 'string' ? raw.model : null;
  const secrets = Object.values(ctx.credentials);
  if (carriesSecret(raw.key, secrets) || (model !== null && carriesSecret(model, secrets)))
    throw malformed('usage window named like a credential');
  const consumed = amountOf(raw.consumed);
  const allowance = raw.allowance === null ? null : amountOf(raw.allowance);
  if (consumed === null || (allowance === null && raw.allowance !== null))
    throw malformed('usage window without amounts');
  return {
    key: raw.key,
    unit: raw.unit,
    allowance,
    consumed,
    resetsAt: isoOrNull(raw.resetsAt),
    shared: raw.shared === true,
    ...(model === null ? {} : { model }),
  };
}

const isUnit = (value: unknown): value is QuotaUnit =>
  (QUOTA_UNITS as readonly unknown[]).includes(value);

function amountOf(value: unknown): bigint | null {
  if (typeof value === 'string' && /^\d{1,30}$/.test(value)) return BigInt(value);
  const whole = count(value);
  return whole === null ? null : BigInt(whole);
}
