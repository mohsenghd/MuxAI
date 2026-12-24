// The opt-in live smoke check (acceptance A10): every refusal, and the shared budget, through the
// gateway's own adapter in live mode. No seller is called: the adapter's one way out
// (`upstreamFetch`) and its DNS lookup are fakes. `cli.ts`, which would use the real ones, is
// started only where it must refuse.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupplierProfile } from '@muxai/contracts';
import {
  AUTHORIZATION_VARIABLE,
  CREDENTIAL_VARIABLE,
  decide,
  PROMPTS,
  run,
  worstCase,
} from '../../../../tests/live-smoke/gate.ts';
import type { SmokeConfig, SmokePlan } from '../../../../tests/live-smoke/gate.ts';
import { liveProfiles } from '../../../../tests/live-smoke/registry.ts';

const { upstreamFetch } = vi.hoisted(() => ({
  upstreamFetch: vi.fn<(url: string, init: RequestInit, config: object) => Promise<Response>>(),
}));
vi.mock('../../../../packages/gateway/src/adapters/connection.ts', () => ({ upstreamFetch }));

/** A public address for every name: the destination rules of live mode pass, no socket is used. */
const lookup = vi.fn(async () => ['93.184.216.34']);

const stream = (input: number, output: number): Response =>
  new Response(
    [
      { choices: [{ delta: { content: 'ready' }, finish_reason: null }] },
      {
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: input, completion_tokens: output },
      },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );

const answer = (status: number, input = 10, output = 4): void => {
  upstreamFetch.mockImplementation(async () =>
    status === 200
      ? stream(input, output)
      : new Response('seller text that must not be shown', { status }),
  );
};

const sentBodies = () =>
  upstreamFetch.mock.calls
    .filter(([, init]) => init.method === 'POST')
    .map(([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>);

beforeEach(() => {
  upstreamFetch.mockReset();
  lookup.mockClear();
  answer(200);
});

const NOW = new Date('2030-03-04T12:00:00Z');

const profile = (over: Partial<SupplierProfile> = {}): SupplierProfile => ({
  id: 'made-up-api',
  version: 1,
  family: 'other',
  channel: 'OFFICIAL_API',
  seller: 'Made-up seller',
  product: 'Made-up product',
  label: { en: 'Made up', fa: 'ساختگی' },
  commercialUse: 'PERMITTED_BY_PUBLIC_TERMS',
  commercialModes: ['METERED'],
  overage: 'UNKNOWN',
  supplierHardStopAvailable: false,
  dialect: 'openai_chat_completions',
  auth: 'AUTHORIZATION_BEARER',
  credentialKinds: ['api_key'],
  regions: [{ id: 'r1', label: 'R1', baseUrls: ['https://seller.invalid/v1'] }],
  chatPath: '/chat/completions',
  models: [{ upstreamModel: 'made-up-model', suggestedModelId: null, streaming: true }],
  usage: { parser: 'openai_usage', inResponse: true, inStream: true },
  errors: { parser: 'openai_error', rules: [] },
  connectionCheck: null,
  balance: null,
  quota: null,
  identity: null,
  chargeUnits: ['TOKENS_TOTAL'],
  reset: null,
  keysShareAccountQuota: true,
  requires: [],
  sources: [],
  notes: [],
  ...over,
});

const config = (over: Partial<SmokeConfig> = {}): SmokeConfig => ({
  profileId: 'made-up-api',
  region: 'r1',
  model: 'made-up-model',
  budgetNanoUsd: '1000000',
  inputNanoUsdPerMillionTokens: '1000000000',
  outputNanoUsdPerMillionTokens: '2000000000',
  requests: 3,
  retries: 1,
  maxOutputTokens: 16,
  ...over,
});

const env = (over: Record<string, string | undefined> = {}) => ({
  [AUTHORIZATION_VARIABLE]: 'made-up-api:2030-03-04',
  [CREDENTIAL_VARIABLE]: 'not-a-real-key',
  ...over,
});

interface Case {
  env?: Record<string, string | undefined>;
  config?: Partial<SmokeConfig>;
  profile?: Partial<SupplierProfile>;
}

const decideWith = (c: Case = {}) =>
  decide({
    env: env(c.env),
    config: config(c.config),
    profiles: [profile(c.profile)],
    now: NOW,
  });

describe('refusals', () => {
  const refusals: [string, Case, RegExp][] = [
    ['CI', { env: { CI: 'true' } }, /CI/],
    ['no authorization', { env: { [AUTHORIZATION_VARIABLE]: undefined } }, /off by default/],
    ['yesterday', { env: { [AUTHORIZATION_VARIABLE]: 'made-up-api:2030-03-03' } }, /exactly/],
    ['another profile', { env: { [AUTHORIZATION_VARIABLE]: 'other:2030-03-04' } }, /exactly/],
    ['a bare yes', { env: { [AUTHORIZATION_VARIABLE]: 'true' } }, /exactly/],
    ['a synthetic profile', { profile: { channel: 'SYNTHETIC' } }, /SYNTHETIC/],
    ['interactive only', { profile: { commercialUse: 'INTERACTIVE_ONLY' } }, /interactive/],
    ['no agreement', { profile: { commercialUse: 'REQUIRES_AGREEMENT' } }, /agreement/],
    ['no published address', { profile: { regions: [] } }, /published address/],
    ['unknown region', { config: { region: 'r2' } }, /region/],
    [
      'plain http',
      { profile: { regions: [{ id: 'r1', label: '', baseUrls: ['http://seller.invalid'] }] } },
      /https/,
    ],
    [
      'a host label with a dot',
      {
        profile: {
          regions: [{ id: 'r1', label: '', baseUrls: ['https://{id}.seller.invalid'] }],
        },
        config: { hostLabel: 'evil.example' },
      },
      /DNS label/,
    ],
    ['unknown model', { config: { model: 'another' } }, /model/],
    ['zero budget', { config: { budgetNanoUsd: '0' } }, /budget/],
    ['unreadable budget', { config: { budgetNanoUsd: '1e9' } }, /budget/],
    ['budget above the ceiling', { config: { budgetNanoUsd: '1000000001' } }, /ceiling/],
    ['no price', { config: { outputNanoUsdPerMillionTokens: '0' } }, /price/],
    ['too many requests', { config: { requests: 6 } }, /requests/],
    ['too many retries', { config: { retries: 2 } }, /retries/],
    ['too long an answer', { config: { maxOutputTokens: 257 } }, /maxOutputTokens/],
    ['no credential', { env: { [CREDENTIAL_VARIABLE]: undefined } }, /is not set/],
  ];

  it.each(refusals)('refuses: %s', async (_name, c, reason) => {
    const decision = decideWith(c);
    // As the command does: only an allowed run reaches the adapter.
    if (decision.ok) await run(decision.plan, { lookup });
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toMatch(reason);
      expect(decision.reason).not.toContain('not-a-real-key');
    }
    expect(upstreamFetch).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses a key of an interactive plan, and a provider path the product does not have', () => {
    const real = (id: string, over: Partial<SmokeConfig>, key: string) => {
      const found = liveProfiles().find((p) => p.id === id)!;
      return decide({
        env: env({ [AUTHORIZATION_VARIABLE]: `${id}:2030-03-04`, [CREDENTIAL_VARIABLE]: key }),
        config: config({
          profileId: id,
          region: found.regions[0]!.id,
          model: found.models[0]!.upstreamModel,
          agreementReference: 'AGR-TEST',
          ...over,
        }),
        profiles: liveProfiles(),
        now: NOW,
      });
    };
    expect(real('moonshot-api', {}, 'sk-kimi-not-real')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/interactive/),
    });
    expect(real('deepseek-api', { adapterPath: 'provider' }, 'sk-not-real')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/zai and moonshot/),
    });
    expect(real('deepseek-api', { hostLabel: 'ws' }, 'sk-not-real')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/takes no hostLabel/),
    });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('refuses a profile that is not in the registry', () => {
    const decision = decide({ env: env(), config: config(), profiles: [], now: NOW });
    expect(decision).toMatchObject({ ok: false, reason: expect.stringMatching(/registry/) });
  });

  it('judges the newest version of a profile', () => {
    const decision = decide({
      env: env(),
      config: config(),
      profiles: [profile(), profile({ version: 2, commercialUse: 'INTERACTIVE_ONLY' })],
      now: NOW,
    });
    expect(decision.ok).toBe(false);
  });

  it('allows only when everything holds', () => {
    expect(decideWith().ok).toBe(true);
  });

  it('the command itself refuses with the committed configuration', () => {
    // What the command is given: the live registry, with no fixture in it.
    expect(liveProfiles().filter((p) => p.channel === 'SYNTHETIC')).toEqual([]);
    const root = path.resolve(fileURLToPath(import.meta.url), '../../../../..');
    const inherited = { ...process.env };
    delete inherited[AUTHORIZATION_VARIABLE];
    delete inherited[CREDENTIAL_VARIABLE];
    delete inherited.CI;
    const done = spawnSync(process.execPath, ['tests/live-smoke/cli.ts'], {
      cwd: root,
      env: inherited,
      encoding: 'utf8',
    });
    expect(done.status).toBe(2);
    expect(done.stderr).toContain('Nothing was called');
  });
});

describe('a run through the adapter', () => {
  const plan = (over: Partial<SmokeConfig> = {}): SmokePlan => {
    const decision = decideWith({ config: over });
    if (!decision.ok) throw new Error(decision.reason);
    return decision.plan;
  };
  const go = (p: SmokePlan) => run(p, { lookup });
  const lost = () =>
    upstreamFetch.mockImplementation(async () => {
      throw new TypeError('not-a-real-key', { cause: { code: 'ECONNRESET' } });
    });

  it('counts reported usage and stops before the request that would pass it', async () => {
    const worst = worstCase(plan(), PROMPTS[0]!);
    // Room for one worst case and a little: the second request's worst case does not fit.
    const tight = plan({ budgetNanoUsd: String(worst + 10n) });
    const result = await go(tight);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ stopped: 'budget', succeeded: 1, spent: 18_000n });
    expect(result.spent).toBeLessThanOrEqual(tight.budget);
  });

  it('sends nothing when the first worst case does not fit', async () => {
    const result = await go(plan({ budgetNanoUsd: '10' }));
    expect(upstreamFetch).not.toHaveBeenCalled();
    expect(result.stopped).toBe('budget');
  });

  it.each([
    ['a server error', () => answer(503)],
    ['a lost connection', lost],
  ])('never passes the budget when every attempt ends in %s', async (_name, arrange) => {
    arrange();
    const worst = worstCase(plan(), PROMPTS[0]!);
    for (const room of [1n, 2n, 3n, 20n]) {
      upstreamFetch.mockClear();
      const limit = room * worst + worst / 2n;
      const result = await go(plan({ budgetNanoUsd: String(limit), requests: 5, retries: 1 }));
      expect(result.spent).toBeLessThanOrEqual(limit);
      expect(result.spent).toBe(BigInt(result.attempts) * worst);
      expect(upstreamFetch).toHaveBeenCalledTimes(result.attempts);
      // One attempt and one retry; the run ends at a request that stays unanswered.
      expect(result.attempts).toBe(room === 1n ? 1 : 2);
      expect(result.stopped).toBe(room === 1n ? 'budget' : 'failure');
      expect(result.log.join()).not.toMatch(/seller text|not-a-real-key/);
    }
  });

  it('holds the budget across requests when each one needs its retry', async () => {
    let calls = 0;
    upstreamFetch.mockImplementation(async () =>
      (calls += 1) % 2 === 1 ? new Response('', { status: 500 }) : stream(10, 4),
    );
    const worst = worstCase(plan(), PROMPTS[0]!);
    const limit = 3n * worst;
    const result = await go(plan({ budgetNanoUsd: String(limit), requests: 5, retries: 1 }));
    expect(result.stopped).toBe('budget');
    expect(result.spent).toBeLessThanOrEqual(limit);
    expect(result.attempts).toBe(upstreamFetch.mock.calls.length);
  });

  it.each([401, 402, 403, 429])('does not repeat HTTP %i', async (status) => {
    answer(status);
    const result = await go(plan());
    expect(result).toMatchObject({ attempts: 1, succeeded: 0, stopped: 'failure' });
    expect(result.log).toEqual([`request 1: HTTP ${status}`]);
  });

  it('stops at an answer without usage, and at one that costs more than estimated', async () => {
    upstreamFetch.mockImplementation(
      async () =>
        new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
    );
    const worst = worstCase(plan(), PROMPTS[0]!);
    expect(await go(plan())).toMatchObject({ attempts: 1, spent: worst, stopped: 'failure' });
    answer(200, 100_000, 100_000);
    expect(await go(plan())).toMatchObject({ attempts: 1, stopped: 'over_estimate' });
  });

  it('sends synthetic prompts only, with the credential in the profile header', async () => {
    const result = await go(plan());
    expect(result).toMatchObject({ stopped: 'done', succeeded: 3 });
    for (const [url, init, how] of upstreamFetch.mock.calls) {
      expect(url).toBe('https://seller.invalid/v1/chat/completions');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer not-a-real-key');
      expect(how).toMatchObject({ mode: 'live' });
    }
    for (const body of sentBodies()) {
      const messages = body.messages as { content: string }[];
      expect(messages).toHaveLength(1);
      expect(PROMPTS).toContain(messages[0]!.content);
      expect(body).toMatchObject({ model: 'made-up-model', max_tokens: 16 });
    }
  });

  it('refuses a name that resolves to a private address, before anything is sent', async () => {
    const result = await run(plan(), { lookup: async () => ['10.0.0.7'] });
    expect(upstreamFetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ succeeded: 0, stopped: 'failure' });
  });
});

describe('the registry profiles', () => {
  const callable = liveProfiles().filter(
    (p) => p.commercialUse !== 'INTERACTIVE_ONLY' && p.regions.length > 0,
  );

  const planOf = (id: string, over: Partial<SmokeConfig> = {}): SmokePlan => {
    const found = liveProfiles().find((p) => p.id === id)!;
    const region = found.regions[0]!;
    const decision = decide({
      env: env({ [AUTHORIZATION_VARIABLE]: `${id}:2030-03-04` }),
      config: config({
        profileId: id,
        region: region.id,
        model: found.models[0]!.upstreamModel,
        agreementReference: 'AGR-TEST',
        ...(region.baseUrls.every((url) => url.includes('{')) ? { hostLabel: 'ws-1' } : {}),
        budgetNanoUsd: '1000000000',
        requests: 5,
        ...over,
      }),
      profiles: liveProfiles(),
      now: NOW,
    });
    if (!decision.ok) throw new Error(`${id}: ${decision.reason}`);
    return decision.plan;
  };

  /** A free check, where the profile has one, is answered as an account with money. */
  const balanceThen = (chatStatus: number): void => {
    upstreamFetch.mockImplementation(async (url, init) => {
      if (init.method !== 'POST') {
        return Response.json(
          url.includes('moonshot')
            ? {
                code: 0,
                status: true,
                data: { available_balance: 1, voucher_balance: 0, cash_balance: 1 },
              }
            : {
                is_available: true,
                balance_infos: [
                  {
                    currency: 'USD',
                    total_balance: '1.00',
                    granted_balance: '0.00',
                    topped_up_balance: '1.00',
                  },
                ],
              },
        );
      }
      return chatStatus === 200 ? stream(10, 4) : new Response('', { status: chatStatus });
    });
  };

  it('has a callable profile for each of the four families', () => {
    expect([...new Set(callable.map((p) => p.family))].sort()).toEqual([
      'deepseek',
      'glm',
      'kimi',
      'qwen',
    ]);
  });

  it.each(callable.map((p) => p.id))(
    '%s: calls only its own address, within the budget',
    async (id) => {
      balanceThen(500);
      const p = planOf(id);
      const result = await run(p, { lookup });
      expect(result.attempts).toBe(2);
      expect(result.spent).toBeLessThanOrEqual(p.budget);
      for (const [url] of upstreamFetch.mock.calls)
        expect(url.startsWith(`${p.baseUrl}/`)).toBe(true);
      // The free check, when the profile has one, is a GET; a chat request is never the check.
      const checks = upstreamFetch.mock.calls.filter(([, init]) => init.method !== 'POST');
      expect(checks).toHaveLength(p.profile.connectionCheck?.free ? 1 : 0);
      expect(sentBodies()).toHaveLength(2);
    },
  );

  it('sends no chat request when the free check is refused', async () => {
    answer(401);
    const result = await run(planOf('deepseek-api'), { lookup });
    expect(result).toMatchObject({ attempts: 0, spent: 0n, stopped: 'connection' });
    expect(sentBodies()).toEqual([]);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['zai-api-bundle', 'max_tokens'],
    ['moonshot-api', 'max_completion_tokens'],
  ])('%s through the provider path sends %s', async (id, parameter) => {
    const result = await run(planOf(id, { adapterPath: 'provider', requests: 1 }), { lookup });
    expect(result).toMatchObject({ succeeded: 1, stopped: 'done' });
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(sentBodies()[0]).toMatchObject({ [parameter]: 16 });
  });
});
