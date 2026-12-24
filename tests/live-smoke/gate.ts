// The opt-in live smoke check (acceptance A10): everything that decides whether, and how far, a
// request may go to a seller. Every call goes through MuxAI's own gateway adapter in live mode, so
// a pass says something about the product's path. Money is integer nano-USD. Read README.md before
// changing a rule.
import type { SupplierProfile } from '../../packages/contracts/src/supply-profiles.ts';
import type { UpstreamContext } from '../../packages/contracts/src/index.ts';
import {
  createContractedSupplierAdapter,
  createMeteredVendorAdapter,
  hostLabelsOf,
  refusedInteractiveKey,
  resolveBaseUrl,
  UpstreamError,
  wireOptions,
} from '../../packages/gateway/src/index.ts';
import type { HostLookup } from '../../packages/gateway/src/index.ts';

/** `<profileId>:<today, UTC>`. Set by the owner, in the shell, for one day. */
export const AUTHORIZATION_VARIABLE = 'MUXAI_LIVE_SMOKE_AUTHORIZATION';
/** The seller's API credential for this run. Never written anywhere. */
export const CREDENTIAL_VARIABLE = 'MUXAI_LIVE_SMOKE_API_KEY';

/** No configuration can raise a run above this: 1 USD. */
export const BUDGET_CEILING_NANO = 1_000_000_000n;
const MAX_REQUESTS = 5;
const MAX_RETRIES = 1;
const MAX_OUTPUT_TOKENS = 256;

/** Synthetic text only; no configuration can supply another prompt. */
export const PROMPTS: readonly string[] = [
  'Synthetic connectivity check. Reply with the single word: ready.',
  'Synthetic connectivity check. What is two plus two? Answer with one number.',
  'Synthetic connectivity check. Name one primary colour, one word only.',
];

export interface SmokeConfig {
  profileId: string;
  /** Region id of the profile. */
  region: string;
  /** Fills the `{name}` part of a base address, when the region has one. */
  hostLabel?: string;
  /** One of the profile's model ids. */
  model: string;
  /** The hard limit of one run. "0" = nothing may be spent. */
  budgetNanoUsd: string;
  /** The seller's metered prices, copied by the operator from the seller's price page. */
  inputNanoUsdPerMillionTokens: string;
  outputNanoUsdPerMillionTokens: string;
  requests: number;
  retries: number;
  maxOutputTokens: number;
  /** Required for a product sold only under an agreement: its reference. */
  agreementReference?: string;
  /**
   * Which of the product's two paths is checked: the supply connection (default) or the provider
   * registered under Providers, which only the metered `zai` and `moonshot` kinds have of their own.
   */
  adapterPath?: 'connection' | 'provider';
}

export interface SmokePlan {
  profile: SupplierProfile;
  region: string;
  baseUrl: string;
  /** `null` = the supply connection's adapter; else the metered provider kind. */
  meteredKind: 'zai' | 'moonshot' | null;
  model: string;
  credential: string;
  budget: bigint;
  inputPrice: bigint;
  outputPrice: bigint;
  requests: number;
  retries: number;
  maxOutputTokens: number;
}

export type Decision = { ok: true; plan: SmokePlan } | { ok: false; reason: string };

const refuse = (reason: string): Decision => ({ ok: false, reason });

const nano = (value: unknown): bigint | null =>
  typeof value === 'string' && /^\d{1,15}$/.test(value) ? BigInt(value) : null;

const between = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** Every condition must hold; the first that does not is the answer. Calls nothing. */
export function decide(input: {
  env: Record<string, string | undefined>;
  config: SmokeConfig;
  profiles: readonly SupplierProfile[];
  now: Date;
}): Decision {
  const { env, config, profiles, now } = input;
  if (env.CI) return refuse('it never runs in CI');

  const authorization = env[AUTHORIZATION_VARIABLE];
  if (!authorization) {
    return refuse(`not authorized: ${AUTHORIZATION_VARIABLE} is not set (off by default)`);
  }
  const today = now.toISOString().slice(0, 10);
  if (authorization !== `${config.profileId}:${today}`) {
    return refuse(
      `${AUTHORIZATION_VARIABLE} must be exactly "<the configured profile id>:${today}" (UTC)`,
    );
  }

  const matches = profiles.filter((p) => p.id === config.profileId);
  const profile = matches.reduce<SupplierProfile | undefined>(
    (latest, p) => (latest && latest.version >= p.version ? latest : p),
    undefined,
  );
  if (!profile) return refuse('the configured profile is not in the registry');
  if (profile.channel === 'SYNTHETIC') return refuse('a SYNTHETIC profile is a local fixture');
  if (profile.commercialUse === 'INTERACTIVE_ONLY') {
    return refuse('the product is for interactive use only and is never called by a backend');
  }
  if (profile.commercialUse === 'REQUIRES_AGREEMENT' && !config.agreementReference?.trim()) {
    return refuse('the product needs a written agreement: agreementReference is empty');
  }

  const region = profile.regions.find((r) => r.id === config.region);
  if (!region) {
    return refuse(
      profile.regions.length === 0
        ? 'the profile has no published address; this command calls published addresses only'
        : 'the configured region is not one of the profile',
    );
  }
  const wanted = config.hostLabel ? 1 : 0;
  const template = region.baseUrls.find((address) => hostLabelsOf(address).length === wanted);
  if (template === undefined) {
    return refuse(
      wanted ? 'the configured region takes no hostLabel' : 'the address needs hostLabel',
    );
  }
  const [name] = hostLabelsOf(template);
  const address = resolveBaseUrl(
    profile,
    region.id,
    name === undefined ? {} : { [name]: config.hostLabel! },
  );
  if (!address.ok) return refuse('hostLabel must be a single DNS label (lower case)');
  if (!address.baseUrl.startsWith('https://')) {
    return refuse('the profile address is not a usable https address');
  }

  let meteredKind: SmokePlan['meteredKind'] = null;
  if (config.adapterPath !== undefined && config.adapterPath !== 'connection') {
    const kind = { glm: 'zai', kimi: 'moonshot' } as Partial<
      Record<SupplierProfile['family'], 'zai' | 'moonshot'>
    >;
    meteredKind = kind[profile.family] ?? null;
    if (config.adapterPath !== 'provider' || meteredKind === null) {
      return refuse('adapterPath "provider" exists for the zai and moonshot kinds only');
    }
  }
  if (!profile.models.some((m) => m.upstreamModel === config.model)) {
    return refuse('the configured model is not one of the profile');
  }

  const budget = nano(config.budgetNanoUsd);
  if (budget === null || budget === 0n) return refuse('the budget is zero or unreadable');
  if (budget > BUDGET_CEILING_NANO) return refuse('the budget is above the ceiling of 1 USD');
  const inputPrice = nano(config.inputNanoUsdPerMillionTokens);
  const outputPrice = nano(config.outputNanoUsdPerMillionTokens);
  if (inputPrice === null || outputPrice === null || inputPrice === 0n || outputPrice === 0n) {
    return refuse('both prices must be positive: without them no worst case can be bounded');
  }
  if (!between(config.requests, 1, MAX_REQUESTS)) return refuse(`requests is 1 to ${MAX_REQUESTS}`);
  if (!between(config.retries, 0, MAX_RETRIES)) return refuse(`retries is 0 to ${MAX_RETRIES}`);
  if (!between(config.maxOutputTokens, 1, MAX_OUTPUT_TOKENS)) {
    return refuse(`maxOutputTokens is 1 to ${MAX_OUTPUT_TOKENS}`);
  }
  const credential = env[CREDENTIAL_VARIABLE];
  if (!credential) return refuse(`${CREDENTIAL_VARIABLE} is not set`);
  if (refusedInteractiveKey(profile, credential) !== null) {
    return refuse('the credential is a key of a plan for interactive use only');
  }

  return {
    ok: true,
    plan: {
      profile,
      region: region.id,
      baseUrl: address.baseUrl,
      meteredKind,
      model: config.model,
      credential,
      budget,
      inputPrice,
      outputPrice,
      requests: config.requests,
      retries: config.retries,
      maxOutputTokens: config.maxOutputTokens,
    },
  };
}

/** Rounded up: a fraction of a nano-USD counts as one. */
function priceOf(plan: SmokePlan, inputTokens: bigint, outputTokens: bigint): bigint {
  return (inputTokens * plan.inputPrice + outputTokens * plan.outputPrice + 999_999n) / 1_000_000n;
}

/** A token is at least one byte of the prompt; the rest covers the message framing. */
export function worstCase(plan: SmokePlan, prompt: string): bigint {
  const inputBound = BigInt(Buffer.byteLength(prompt, 'utf8') + 64);
  return priceOf(plan, inputBound, BigInt(plan.maxOutputTokens));
}

export interface RunResult {
  /** Chat attempts. The free connection check is not one. */
  attempts: number;
  succeeded: number;
  /** What the run counts as spent: reported usage at the configured prices, else the worst case. */
  spent: bigint;
  stopped: 'done' | 'budget' | 'failure' | 'over_estimate' | 'connection';
  /** Status codes and outcomes only: never a body, a header or the credential. */
  log: string[];
}

export interface RunOptions {
  /** Test seam for DNS; the destination rules of live mode are applied to what it answers. */
  lookup?: HostLookup;
}

const TIMEOUT_MS = 60_000;

/** The adapter the product would use for this profile, in live mode: never a fixture, never demo. */
function adapterOf(plan: SmokePlan, { lookup }: RunOptions) {
  const config = { mode: 'live' as const, ...(lookup ? { lookup } : {}) };
  if (plan.meteredKind !== null) {
    return {
      connection: null,
      chat: createMeteredVendorAdapter({ ...config, kind: plan.meteredKind }),
    };
  }
  const connection = createContractedSupplierAdapter({ ...config, profiles: [plan.profile] });
  return { connection, chat: connection };
}

function contextOf(plan: SmokePlan, requestId: string): UpstreamContext {
  const { profile } = plan;
  return {
    providerId: 'live-smoke',
    routeId: 'live-smoke',
    baseUrl: plan.baseUrl,
    upstreamModel: plan.model,
    credentials: { apiKey: plan.credential },
    // The connection's adapter takes the profile reference; the provider path its wire options.
    options:
      plan.meteredKind === null
        ? { profileId: profile.id, profileVersion: profile.version, region: plan.region }
        : wireOptions(profile),
    timeoutMs: TIMEOUT_MS,
    requestId,
  };
}

/** Only a server error or silence may be repeated; anything else is the seller's or our answer. */
function mayRepeat({ answeredStatus, code, detail }: UpstreamError): boolean {
  if (answeredStatus !== null) return answeredStatus >= 500;
  return code === 'upstream_timeout' || (detail?.startsWith('network error') ?? false);
}

const described = (error: UpstreamError): string =>
  error.answeredStatus !== null ? `HTTP ${error.answeredStatus}` : error.code;

/**
 * One budget for every request and retry of the run. An attempt's worst case is taken from it
 * before the attempt starts and is given back only as far as the seller's own usage proves less.
 */
export async function run(plan: SmokePlan, options: RunOptions = {}): Promise<RunResult> {
  const result: RunResult = { attempts: 0, succeeded: 0, spent: 0n, stopped: 'done', log: [] };
  const adapter = adapterOf(plan, options);

  // Only a check the profile documents as free; a chat request is never sent as a check.
  if (adapter.connection && plan.profile.connectionCheck?.free) {
    const check = await adapter.connection.checkConnection(contextOf(plan, 'live-smoke-check'));
    result.log.push(`connection check: ${check.status}`);
    if (!check.ok) {
      result.stopped = 'connection';
      return result;
    }
  }

  for (let request = 0; request < plan.requests; request += 1) {
    const prompt = PROMPTS[request % PROMPTS.length]!;
    let answered = false;
    for (let attempt = 0; attempt <= plan.retries && !answered; attempt += 1) {
      const held = worstCase(plan, prompt);
      if (result.spent + held > plan.budget) {
        result.stopped = 'budget';
        result.log.push(`request ${request + 1}: not sent, its worst case would pass the budget`);
        return result;
      }
      result.spent += held;
      result.attempts += 1;

      let usage: { input: bigint; output: bigint } | null = null;
      let failure: UpstreamError | null = null;
      const events = adapter.chat.chat(
        {
          model: plan.model,
          messages: [{ role: 'user', content: prompt }],
          maxOutputTokens: plan.maxOutputTokens,
          stream: true,
        },
        contextOf(plan, `live-smoke-${request + 1}-${attempt + 1}`),
      );
      try {
        for await (const event of events) {
          if (event.type === 'error') {
            failure =
              event.error instanceof UpstreamError
                ? event.error
                : new UpstreamError('upstream_error', 'The call failed.');
          } else if (event.type === 'usage') {
            const u = event.usage;
            // Cached and cache-write tokens count at the full input price.
            usage = {
              input: BigInt(u.inputTokens + u.cachedInputTokens + u.cacheWriteTokens),
              output: BigInt(u.outputTokens),
            };
          }
        }
      } catch (error) {
        failure =
          error instanceof UpstreamError
            ? error
            : new UpstreamError('upstream_error', 'The call failed.');
      }
      if (failure) {
        result.log.push(`request ${request + 1}: ${described(failure)}`);
        if (!mayRepeat(failure)) break;
        continue;
      }
      if (!usage) {
        result.log.push(`request ${request + 1}: answered without readable usage`);
        result.stopped = 'failure';
        return result;
      }
      const actual = priceOf(plan, usage.input, usage.output);
      result.spent += actual - held;
      result.succeeded += 1;
      answered = true;
      result.log.push(`request ${request + 1}: ok, ${usage.input} in, ${usage.output} out`);
      if (actual > held) {
        result.stopped = 'over_estimate';
        return result;
      }
    }
    if (!answered) {
      result.stopped = 'failure';
      return result;
    }
  }
  return result;
}
