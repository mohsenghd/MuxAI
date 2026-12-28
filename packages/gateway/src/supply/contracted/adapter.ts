// The one adapter behind every supplier profile. The profile is data; everything that acts on it is
// here. A connection stores a reference to its profile, nothing it stores can add an address, a
// header or a path. docs/planning/phase3/T01-plan.md.
import type {
  ConnectionCheckResult,
  ConnectionCheckStatus,
  ProfileEndpoint,
  ProfileSupplyFunctions,
  ProviderAdapter,
  SupplierBalanceReport,
  SupplierProfile,
  SupplierQuotaReport,
  Supported,
  SupplyFailureClass,
  SupplySourceAdapter,
  UpstreamContext,
} from '@muxai/contracts';
import {
  apiKeyOf,
  classify,
  malformed,
  MAX_JSON_BODY,
  notConfigured,
  openCall,
  readLimited,
} from '../../adapters/http.ts';
import type { HttpAdapterConfig } from '../../adapters/http.ts';
import { createOpenAiCompatibleAdapter } from '../../adapters/openai-compatible.ts';
import { toUpstreamError, UpstreamError } from '../../errors.ts';
import { applyErrorRules, errorCodes, ruleFor } from '../parsers/errors.ts';
import {
  BALANCE_READERS,
  IDENTITY_READERS,
  isBalanceParser,
  isQuotaParser,
  QUOTA_READERS,
} from '../parsers/index.ts';
import { diagnoseRefusedKey, refusedInteractiveKey } from '../parsers/region.ts';
import { syntheticQuotaSignal } from '../parsers/synthetic.ts';
import { USAGE_READERS } from '../parsers/usage.ts';
import { allowsBaseUrl, profileRefOf, supplierProfiles } from '../profiles/index.ts';
import { classifyByStatus } from '../supply-adapter.ts';
import { staysUncalled } from './connection.ts';
import { wireOptions } from './wire.ts';

export interface ContractedAdapterConfig extends Pick<HttpAdapterConfig, 'mode' | 'lookup'> {
  /** Test seam; default: the registry of this mode. */
  profiles?: readonly SupplierProfile[];
}

export type ContractedSupplierAdapter = SupplySourceAdapter & ProfileSupplyFunctions;

interface Connection {
  profile: SupplierProfile;
  ctx: UpstreamContext;
}

/** What a balance, quota or identity answer says about the account. */
interface Finding {
  status: ConnectionCheckStatus;
  failureClass?: SupplyFailureClass;
}

export function hasProfileFunctions(
  adapter: ProviderAdapter | undefined,
): adapter is ProviderAdapter & ProfileSupplyFunctions {
  return adapter !== undefined && 'checkConnection' in adapter && 'capabilitiesFor' in adapter;
}

export function createContractedSupplierAdapter(
  config: ContractedAdapterConfig,
): ContractedSupplierAdapter {
  // A fixture handed in by mistake would still not exist in live mode.
  const profiles = (config.profiles ?? supplierProfiles(config.mode)).filter(
    ({ channel }) => config.mode === 'demo' || channel !== 'SYNTHETIC',
  );
  const chats = new Map<SupplierProfile, ProviderAdapter>();

  const profileOf = (ctx: UpstreamContext): SupplierProfile | null => {
    const ref = profileRefOf(ctx.options);
    return (
      profiles.find((p) => p.id === ref?.profileId && p.version === ref.profileVersion) ?? null
    );
  };

  /** Everything that forbids the call before it is made. Throws; nothing has been sent then. */
  function connect(ctx: UpstreamContext): Connection {
    const profile = profileOf(ctx);
    if (!profile) throw notConfigured('unknown supplier profile');
    if (profile.commercialUse === 'INTERACTIVE_ONLY') throw notPermitted();
    const region = profileRefOf(ctx.options)?.region ?? null;
    if (!allowsBaseUrl(profile, region, ctx.baseUrl))
      throw notConfigured('address does not belong to the supplier profile');
    // Only the profile's own options: a row cannot switch the key off or change the protocol.
    const own = { ...ctx, options: wireOptions(profile) };
    if (refusedInteractiveKey(profile, apiKeyOf(own) ?? '')) throw notPermitted();
    return { profile, ctx: own };
  }

  const uncalled = ({ baseUrl }: UpstreamContext) => staysUncalled({ mode: config.mode, baseUrl });

  /** The last step before anything is sent. */
  function mayCall(ctx: UpstreamContext): void {
    if (uncalled(ctx)) throw notConfigured(DEMO_ONLY_LOCAL);
  }

  function httpOf(profile: SupplierProfile): HttpAdapterConfig {
    return {
      mode: config.mode,
      kind: 'contracted_supplier',
      ...(config.lookup ? { lookup: config.lookup } : {}),
      readError: (answer, error) =>
        applyErrorRules(
          profile.errors,
          answer,
          error,
          // Only the fixture has documented quota headers.
          profile.channel === 'SYNTHETIC' ? syntheticQuotaSignal(answer.headers) : null,
        ),
    };
  }

  function chatOf(profile: SupplierProfile): ProviderAdapter {
    const known = chats.get(profile);
    if (known) return known;
    const adapter = createOpenAiCompatibleAdapter({
      ...httpOf(profile),
      chatPath: profile.chatPath,
      headers: (ctx) => authHeaders(profile, ctx),
      readUsage: USAGE_READERS[profile.usage.parser],
    });
    chats.set(profile, adapter);
    return adapter;
  }

  async function get(
    { profile, ctx }: Connection,
    endpoint: ProfileEndpoint<string>,
    http = httpOf(profile),
  ): Promise<string> {
    mayCall(ctx);
    // Every account query passes here. One that may cost money is never sent, whoever asks.
    if (!endpoint.free) throw notPermitted();
    const call = openCall(ctx, http);
    try {
      const response = await call.send(endpoint.path, {
        method: endpoint.method,
        headers: { ...authHeaders(profile, ctx), accept: 'application/json' },
      });
      return await readLimited(response, MAX_JSON_BODY);
    } catch (error) {
      throw classify(error, call);
    }
  }

  async function checkConnection(ctx: UpstreamContext): Promise<ConnectionCheckResult> {
    let named: ConnectionCheckStatus | null = null;
    let profile: SupplierProfile | null = null;
    try {
      const connection = connect(ctx);
      profile = connection.profile;
      const endpoint = profile.connectionCheck;
      if (!endpoint?.free)
        return result({ status: 'VERIFICATION_PENDING' }, 'no documented free check');
      // Nothing is known about the account: not checked, which is not a failure.
      if (uncalled(ctx)) return result({ status: 'VERIFICATION_PENDING' }, DEMO_ONLY_LOCAL);
      const http = httpOf(profile);
      const { errors } = profile;
      const raw = await get(connection, endpoint, {
        ...http,
        readError: (answer, error) => {
          const codes = errorCodes(errors.parser, answer.body);
          named = ruleFor(errors.rules, answer.status, codes)?.check ?? null;
          return http.readError?.(answer, error) ?? error;
        },
      });
      return result(findingOf(endpoint.parser, raw, Object.values(ctx.credentials)));
    } catch (error) {
      const failure = toUpstreamError(error);
      const status = named ?? statusOf(failure, profile);
      return result(
        { status, failureClass: classifyByStatus(failure) },
        failure.detail ?? failure.code,
      );
    }
  }

  async function quotaSnapshot(ctx: UpstreamContext): Promise<Supported<SupplierQuotaReport>> {
    const connection = connect(ctx);
    const { quota } = connection.profile;
    if (!quota) return { supported: false, reason: 'not_documented_by_supplier' };
    if (!quota.free) return { supported: false, reason: 'not_free' };
    if (uncalled(ctx)) return { supported: false, reason: 'not_called_in_demo_mode' };
    const raw = await unlessMissing(() => get(connection, quota));
    if (raw === null) return { supported: false, reason: 'usage_report_unavailable' };
    const secrets = Object.values(ctx.credentials);
    return { supported: true, value: QUOTA_READERS[quota.parser](raw, secrets) };
  }

  async function balanceSnapshot(ctx: UpstreamContext): Promise<Supported<SupplierBalanceReport>> {
    const connection = connect(ctx);
    const { balance } = connection.profile;
    if (!balance) return { supported: false, reason: 'not_documented_by_supplier' };
    if (!balance.free) return { supported: false, reason: 'not_free' };
    if (uncalled(ctx)) return { supported: false, reason: 'not_called_in_demo_mode' };
    const raw = await unlessMissing(() => get(connection, balance));
    if (raw === null) return { supported: false, reason: 'balance_unavailable' };
    return BALANCE_READERS[balance.parser](raw, new Date().toISOString());
  }

  return {
    kind: 'contracted_supplier',
    // Depends on the profile: ask `capabilitiesFor`.
    capabilities: () => ({
      quotaReport: false,
      accountInfo: false,
      usageInResponse: false,
      nonBillableHealthCheck: false,
    }),
    capabilitiesFor: (ctx) => {
      const profile = profileOf(ctx);
      const usable = profile !== null && profile.commercialUse !== 'INTERACTIVE_ONLY';
      return {
        quotaReport: usable && profile.quota?.free === true,
        accountInfo: usable && profile.identity?.free === true,
        usageInResponse: usable && profile.usage.inResponse,
        nonBillableHealthCheck: usable && profile.connectionCheck?.free === true,
        balanceReport: usable && profile.balance?.free === true,
        streaming:
          usable &&
          (profile.models.some(({ streaming }) => streaming) ||
            (profile.channel === 'NEGOTIATED_CAPACITY' &&
              profile.models.length === 0 &&
              profile.usage.inStream)),
        overage: profile?.overage ?? 'UNKNOWN',
        supplierHardStopAvailable: profile?.supplierHardStopAvailable ?? false,
      };
    },
    async *chat(req, ctx) {
      let connection: Connection;
      try {
        connection = connect(ctx);
        mayCall(connection.ctx);
      } catch (error) {
        yield { type: 'error', error: toUpstreamError(error) };
        return;
      }
      yield* chatOf(connection.profile).chat(req, connection.ctx);
    },
    healthCheck: async (ctx) => {
      const startedAt = performance.now();
      const { ok, status } = await checkConnection(ctx);
      return { ok, latencyMs: Math.round(performance.now() - startedAt), detail: status };
    },
    validateConnection: async (ctx) => {
      const { ok, status, failureClass } = await checkConnection(ctx);
      return { ok, detail: status, ...(failureClass ? { failureClass } : {}) };
    },
    checkConnection,
    quotaSnapshot,
    balanceSnapshot,
    classifyFailure: classifyByStatus,
  };
}

const DEMO_ONLY_LOCAL = 'demo mode does not call real suppliers';
const notPermitted = (): UpstreamError => {
  const { code, message } = notConfigured('');
  return new UpstreamError(code, message, {
    reachedProvider: false,
    affectsHealth: false,
    detail: PRODUCT_REFUSED,
    // Our own rule, not a decision of the seller.
    failureClass: 'INVALID_CONFIGURATION',
  });
};
const PRODUCT_REFUSED = 'product not permitted for a backend';

function authHeaders(profile: SupplierProfile, ctx: UpstreamContext): Record<string, string> {
  const apiKey = apiKeyOf(ctx) ?? '';
  switch (profile.auth) {
    case 'AUTHORIZATION_BEARER':
      return { authorization: `Bearer ${apiKey}` };
    case 'X_API_KEY':
      return { 'x-api-key': apiKey };
    case 'API_KEY':
      return { 'api-key': apiKey };
  }
}

/** `null` when the account does not offer the call: a missing capability, not a failure. */
async function unlessMissing(load: () => Promise<string>): Promise<string | null> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof UpstreamError && error.answeredStatus === 404) return null;
    throw error;
  }
}

const result = ({ status, failureClass }: Finding, detail?: string): ConnectionCheckResult => ({
  ok: status === 'VERIFIED',
  status,
  ...(detail === undefined ? {} : { detail }),
  ...(failureClass === undefined ? {} : { failureClass }),
  checkedAt: new Date().toISOString(),
});

function findingOf(
  parser: NonNullable<SupplierProfile['connectionCheck']>['parser'],
  raw: string,
  secrets: readonly string[],
): Finding {
  if (isBalanceParser(parser)) {
    const report = BALANCE_READERS[parser](raw, new Date().toISOString());
    if (!report.supported) throw malformed('unreadable balance');
    return report.value.available === false
      ? { status: 'INSUFFICIENT_BALANCE', failureClass: 'QUOTA_EXHAUSTED' }
      : { status: 'VERIFIED' };
  }
  if (isQuotaParser(parser)) {
    const used = QUOTA_READERS[parser](raw, secrets).windows.find(
      ({ allowance, consumed }) => allowance !== null && consumed >= allowance,
    );
    if (!used) return { status: 'VERIFIED' };
    return {
      status: used.shared ? 'SHARED_QUOTA_EXHAUSTED' : 'INSUFFICIENT_BALANCE',
      failureClass: 'QUOTA_EXHAUSTED',
    };
  }
  switch (IDENTITY_READERS[parser](raw)) {
    case 'active':
      return { status: 'VERIFIED' };
    case 'expired':
      return { status: 'TERM_EXPIRED', failureClass: 'SUBSCRIPTION_EXPIRED' };
    case 'restricted':
      return { status: 'ACCOUNT_RESTRICTED', failureClass: 'POLICY_RESTRICTION' };
  }
}

/** Without a rule of the profile: only what the HTTP status says by itself. */
function statusOf(failure: UpstreamError, profile: SupplierProfile | null): ConnectionCheckStatus {
  if (failure.detail === PRODUCT_REFUSED && !failure.reachedProvider)
    return 'PRODUCT_NOT_PERMITTED';
  if (failure.code === 'provider_not_configured') return 'NOT_CONFIGURED';
  switch (failure.answeredStatus) {
    case 401:
      return profile ? diagnoseRefusedKey(profile).status : 'INVALID_SECRET';
    case 402:
      return 'INSUFFICIENT_BALANCE';
    case 403:
      return 'PRODUCT_NOT_PERMITTED';
    case 429:
      return failure.quotaSignal?.scope === 'group' ? 'SHARED_QUOTA_EXHAUSTED' : 'RATE_LIMITED';
    default:
      return 'UNKNOWN_UPSTREAM_RESULT';
  }
}
