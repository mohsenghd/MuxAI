// The opt-in live smoke check (acceptance A10): every refusal, and the shared budget. No seller is
// called: the decision has no transport, the run gets a fake one, and the profiles here are made
// up. `cli.ts`, which holds the real transport, is started only where it must refuse.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SupplierProfile } from '@muxai/contracts';
import {
  AUTHORIZATION_VARIABLE,
  CREDENTIAL_VARIABLE,
  decide,
  PROMPTS,
  run,
  worstCase,
} from '../../../../tests/live-smoke/gate.ts';
import type { SmokeConfig, SmokePlan, Transport } from '../../../../tests/live-smoke/gate.ts';
import { liveProfiles } from '../../../../tests/live-smoke/registry.ts';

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

  it.each(refusals)('refuses: %s', (_name, c, reason) => {
    const decision = decideWith(c);
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toMatch(reason);
      expect(decision.reason).not.toContain('not-a-real-key');
    }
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

describe('the budget', () => {
  const plan = (over: Partial<SmokeConfig> = {}): SmokePlan => {
    const decision = decideWith({ config: over });
    if (!decision.ok) throw new Error(decision.reason);
    return decision.plan;
  };
  const answering = (status: number, input = 10, output = 4) => {
    const sent: { headers: Record<string, string>; body: string }[] = [];
    const transport: Transport = async (request) => {
      sent.push(request);
      return {
        status,
        text:
          status === 200
            ? JSON.stringify({ usage: { prompt_tokens: input, completion_tokens: output } })
            : 'seller text that must not be shown',
      };
    };
    return { sent, transport };
  };

  it('counts reported usage and stops before the request that would pass it', async () => {
    const worst = worstCase(plan(), PROMPTS[0]!);
    // Room for one worst case and a little: the second request's worst case does not fit.
    const tight = plan({ budgetNanoUsd: String(worst + 10n) });
    const { sent, transport } = answering(200);
    const result = await run(tight, transport);
    expect(sent).toHaveLength(1);
    expect(result).toMatchObject({ stopped: 'budget', succeeded: 1, spent: 18_000n });
    expect(result.spent).toBeLessThanOrEqual(tight.budget);
  });

  it('sends nothing when the first worst case does not fit', async () => {
    const { sent, transport } = answering(200);
    const result = await run(plan({ budgetNanoUsd: '10' }), transport);
    expect(sent).toHaveLength(0);
    expect(result.stopped).toBe('budget');
  });

  it('charges every attempt without an answer in full, retries included', async () => {
    const worst = worstCase(plan(), PROMPTS[0]!);
    const failing = await run(plan(), answering(503).transport);
    expect(failing).toMatchObject({ attempts: 2, spent: 2n * worst, stopped: 'failure' });
    expect(failing.log.join()).not.toContain('seller text');

    const oneOnly = plan({ budgetNanoUsd: String(worst) });
    const stopped = await run(oneOnly, async () => {
      throw new Error('not-a-real-key');
    });
    expect(stopped).toMatchObject({ attempts: 1, spent: worst, stopped: 'budget' });
    expect(stopped.log.join()).not.toContain('not-a-real-key');
  });

  it('does not repeat a refusal and stops when an answer costs more than estimated', async () => {
    const refusedRun = await run(plan(), answering(401).transport);
    expect(refusedRun).toMatchObject({ attempts: 1, stopped: 'failure' });
    const dear = await run(plan(), answering(200, 100_000, 100_000).transport);
    expect(dear).toMatchObject({ attempts: 1, stopped: 'over_estimate' });
  });

  it('sends synthetic prompts only, with the credential in the profile header', async () => {
    const { sent, transport } = answering(200);
    const result = await run(plan(), transport);
    expect(result).toMatchObject({ stopped: 'done', succeeded: 3 });
    for (const request of sent) {
      const body = JSON.parse(request.body) as { messages: { content: string }[] };
      expect(PROMPTS).toContain(body.messages[0]!.content);
      expect(request.headers.authorization).toBe('Bearer not-a-real-key');
    }
  });
});
