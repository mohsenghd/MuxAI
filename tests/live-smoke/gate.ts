// The opt-in live smoke check (acceptance A10): everything that decides whether, and how far, a
// request may go to a seller. It holds no transport: `cli.ts` supplies the real one, tests supply
// a fake. Money is integer nano-USD. Read README.md before changing a rule.
import type { SupplierProfile } from '../../packages/contracts/src/supply-profiles.ts';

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
}

export interface SmokePlan {
  profileId: string;
  url: string;
  model: string;
  authScheme: SupplierProfile['auth'];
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
  let base = region.baseUrls[0] ?? '';
  if (base.includes('{')) {
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(config.hostLabel ?? '')) {
      return refuse('the address needs hostLabel, a single DNS label');
    }
    base = base.replace(/\{[^}]*\}/, config.hostLabel!);
  }
  if (!base.startsWith('https://') || base.includes('{')) {
    return refuse('the profile address is not a usable https address');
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

  return {
    ok: true,
    plan: {
      profileId: profile.id,
      url: `${base.replace(/\/+$/, '')}${profile.chatPath}`,
      model: config.model,
      authScheme: profile.auth,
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

export interface TransportRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}
export type Transport = (request: TransportRequest) => Promise<{ status: number; text: string }>;

export interface RunResult {
  attempts: number;
  succeeded: number;
  /** What the run counts as spent: reported usage at the configured prices, else the worst case. */
  spent: bigint;
  stopped: 'done' | 'budget' | 'failure' | 'over_estimate';
  /** Status codes and outcomes only: never a body, a header or the credential. */
  log: string[];
}

const authHeader = (plan: SmokePlan): Record<string, string> =>
  plan.authScheme === 'X_API_KEY'
    ? { 'x-api-key': plan.credential }
    : plan.authScheme === 'API_KEY'
      ? { 'api-key': plan.credential }
      : { authorization: `Bearer ${plan.credential}` };

function reportedUsage(text: string): { input: bigint; output: bigint } | null {
  try {
    const usage = (JSON.parse(text) as { usage?: Record<string, unknown> }).usage;
    const input = usage?.prompt_tokens;
    const output = usage?.completion_tokens;
    if (!between(input, 0, 1_000_000_000) || !between(output, 0, 1_000_000_000)) return null;
    return { input: BigInt(input), output: BigInt(output) };
  } catch {
    return null;
  }
}

/**
 * One budget for every request and retry of the run. An attempt's worst case is taken from it
 * before the attempt starts and is given back only as far as the seller's own usage proves less.
 */
export async function run(plan: SmokePlan, transport: Transport): Promise<RunResult> {
  const result: RunResult = { attempts: 0, succeeded: 0, spent: 0n, stopped: 'done', log: [] };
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
      let status: number;
      let text: string;
      try {
        ({ status, text } = await transport({
          url: plan.url,
          headers: { ...authHeader(plan), 'content-type': 'application/json' },
          body: JSON.stringify({
            model: plan.model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: plan.maxOutputTokens,
            stream: false,
          }),
        }));
      } catch {
        result.log.push(`request ${request + 1}: no answer (network or timeout)`);
        continue;
      }
      if (status !== 200) {
        result.log.push(`request ${request + 1}: HTTP ${status}`);
        // Only a server error may be repeated; a refusal is the seller's answer.
        if (status < 500) break;
        continue;
      }
      const usage = reportedUsage(text);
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
