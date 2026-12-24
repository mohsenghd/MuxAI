import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startSyntheticSupplier, syntheticControl } from '../src/index.ts';
import type { ContractedAccountSpec, SyntheticSupplier } from '../src/index.ts';

const TOKEN = 'test-control-token-0123456789';
let supplier: SyntheticSupplier;
let control: ReturnType<typeof syntheticControl>;

beforeAll(async () => {
  supplier = await startSyntheticSupplier({ controlToken: TOKEN });
  control = syntheticControl(supplier.url, TOKEN);
});
afterAll(async () => {
  await supplier.close();
});
beforeEach(async () => {
  await control.reset();
});

const MESSAGES = [{ role: 'user', content: 'Hello there' }];
/** 3 + 4 + ceil(11 / 4). */
const INPUT = 10;

const bundle = (amount: number, unit: 'TOKENS_TOTAL' | 'REQUESTS' = 'TOKENS_TOTAL') => ({
  unit,
  amount,
});

async function account(spec: Partial<ContractedAccountSpec> = {}): Promise<string> {
  const [created] = await control.contracted.accounts({
    accounts: [{ id: 'a', bundle: bundle(1000), ...spec }],
  });
  return created!.apiKey;
}

const get = (path: string, key: string, signal?: AbortSignal) =>
  fetch(`${supplier.url}/contracted/v1${path}`, {
    headers: { authorization: `Bearer ${key}` },
    ...(signal ? { signal } : {}),
  });

const chat = (key: string, body: object = {}, signal?: AbortSignal) =>
  fetch(`${supplier.url}/contracted/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'synthetic-bundle-chat', messages: MESSAGES, ...body }),
    ...(signal ? { signal } : {}),
  });

const one = async (id = 'a') =>
  (await control.contracted.state()).accounts.find((a) => a.id === id)!;

async function refused(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(response.headers.get('x-muxai-synthetic')).toBe('true');
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe(code);
}

describe('answers', () => {
  it('answers with usage, without and with streaming, and counts it on the bundle', async () => {
    const key = await account();
    const plain = (await (await chat(key, { max_tokens: 5 })).json()) as {
      choices: { message: { content: string }; finish_reason: string }[];
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(plain.usage).toEqual({ prompt_tokens: INPUT, completion_tokens: 5, total_tokens: 15 });
    expect(plain.choices[0]!.finish_reason).toBe('length');

    const lines = (await (await chat(key, { max_tokens: 5, stream: true })).text())
      .split('\n\n')
      .filter(Boolean)
      .map((l) => l.slice(6));
    expect(lines.at(-1)).toBe('[DONE]');
    const last = JSON.parse(lines.at(-2)!) as {
      usage: { total_tokens: number };
      choices: { finish_reason: string }[];
    };
    expect(last.usage.total_tokens).toBe(15);
    expect(last.choices[0]!.finish_reason).toBe('length');
    expect((await one()).bundle.used).toBe(30);
  });

  it('serves identity, quota and balance, and these consume nothing', async () => {
    const key = await account();
    expect(await (await get('/account', key)).json()).toMatchObject({
      synthetic: true,
      id: 'a',
      state: 'active',
    });
    expect(await (await get('/account/usage', key)).json()).toMatchObject({
      windows: [{ key: 'bundle', allowance: '1000', consumed: '0', resetsAt: null, shared: false }],
    });
    expect(await (await get('/user/balance', key)).json()).toEqual({
      is_available: true,
      balance_infos: [
        {
          currency: 'USD',
          total_balance: '100.00',
          granted_balance: '0.00',
          topped_up_balance: '100.00',
        },
      ],
    });
    expect((await one()).bundle.used).toBe(0);
    await account({ balance: null, usageReport: false });
    await refused(await get('/user/balance', key), 404, 'balance_unavailable');
    await refused(await get('/account/usage', key), 404, 'usage_report_unavailable');
  });

  it('lets several keys of one account draw on the same bundle', async () => {
    const [created] = await control.contracted.accounts({
      accounts: [{ id: 'a', bundle: bundle(2, 'REQUESTS'), keys: 2 }],
    });
    const [first, second] = created!.apiKeys;
    expect(first).not.toBe(second);
    expect((await chat(first!)).status).toBe(200);
    expect((await chat(second!)).status).toBe(200);
    await refused(await chat(first!), 402, 'bundle_exhausted');
    expect(await one()).toMatchObject({ acceptedByKey: [1, 1], bundle: { used: 2 } });
  });
});

describe('the bundle', () => {
  it('empties exactly, never passes its amount, and never resets', async () => {
    const key = await account({ bundle: bundle(2 * (INPUT + 5)) });
    expect((await chat(key, { max_tokens: 5 })).status).toBe(200);
    await refused(await chat(key, { max_tokens: 6 }), 402, 'bundle_exhausted');
    expect((await chat(key, { max_tokens: 5 })).status).toBe(200);
    await control.clock({ advanceSeconds: 400 * 24 * 3600 });
    const after = await chat(key, { max_tokens: 1 });
    expect(after.headers.get('retry-after')).toBeNull();
    await refused(after, 402, 'bundle_exhausted');
    expect(await one()).toMatchObject({
      bundle: { amount: 30, used: 30 },
      overflow: { units: 0, costNanoUsd: '0' },
      refusals: { bundleExhausted: 2 },
    });
  });

  it('gives the last room to exactly one of two concurrent requests', async () => {
    const key = await account({ bundle: bundle(1, 'REQUESTS') });
    const both = await Promise.all([chat(key), chat(key)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 402]);
    expect((await one()).bundle.used).toBe(1);
  });

  it('counts the part beyond it as overflow with its cost, only when switched on', async () => {
    const key = await account({
      bundle: bundle(20),
      overflow: { enabled: true, pricePerUnitNanoUsd: '1000' },
    });
    expect((await chat(key, { max_tokens: 5 })).status).toBe(200);
    expect((await chat(key, { max_tokens: 5 })).status).toBe(200);
    expect(await one()).toMatchObject({
      bundle: { used: 20 },
      overflow: { enabled: true, units: 10, costNanoUsd: '10000' },
    });
  });

  it('holds two accounts of 100 under a group cap of 120, also concurrently', async () => {
    const created = await control.contracted.accounts({
      groups: [{ id: 'g', cap: bundle(120, 'REQUESTS') }],
      accounts: ['a', 'b'].map((id) => ({
        id,
        groupId: 'g',
        bundle: bundle(100, 'REQUESTS'),
        overflow: { enabled: id === 'b', pricePerUnitNanoUsd: '1' },
      })),
    });
    const answers = await Promise.all(
      Array.from({ length: 200 }, (_, i) => chat(created[i % 2]!.apiKey, { max_tokens: 1 })),
    );
    expect(answers.filter((r) => r.status === 200)).toHaveLength(120);
    expect(answers.filter((r) => r.status === 429)).toHaveLength(80);
    const state = await control.contracted.state();
    expect(state.groups[0]).toMatchObject({ cap: { amount: 120, used: 120 }, accepted: 120 });
    expect(state.accounts.reduce((n, a) => n + a.bundle.used, 0)).toBe(120);
  });
});

describe('failure switches', () => {
  it('refuses an unknown key, an invalid key and a key of another region alike', async () => {
    const key = await account();
    await refused(await chat('synk_a_wrongsecret'), 401, 'invalid_api_key');
    for (const fault of [{ invalidKey: true }, { regionMismatch: true }]) {
      await control.contracted.faults(fault);
      await refused(await chat(key), 401, 'invalid_api_key');
      await refused(await get('/account', key), 401, 'invalid_api_key');
    }
    await control.contracted.faults({});
    expect((await chat(key)).status).toBe(200);
    expect((await control.contracted.state()).unknownKeyRefusals).toBe(1);
  });

  it('reports a restricted account and refuses its chat and usage by policy', async () => {
    const key = await account();
    const [other] = await control.contracted.accounts({
      accounts: [{ id: 'b', bundle: bundle(1000) }],
    });
    await control.contracted.faults({ accountId: 'a', policyRestriction: true });

    const identity = await get('/account', key);
    expect(identity.status).toBe(200);
    expect(await identity.json()).toMatchObject({ id: 'a', state: 'restricted' });
    await refused(await chat(key), 403, 'policy_restricted');
    await refused(await chat(key, { stream: true }), 403, 'policy_restricted');
    await refused(await get('/account/usage', key), 403, 'policy_restricted');
    // Nothing was served or counted, and only this account is restricted.
    expect((await one()).bundle.used).toBe(0);
    expect((await one()).accepted).toBe(0);
    expect((await chat(other!.apiKey)).status).toBe(200);

    await control.contracted.faults({ accountId: 'a' });
    expect(await (await get('/account', key)).json()).toMatchObject({ state: 'active' });
    expect((await chat(key)).status).toBe(200);
  });

  it('refuses after the term, rate limits and reports a used-up shared quota', async () => {
    const key = await account();
    await control.contracted.faults({ rateLimit: { resetSeconds: 30 }, times: 1 });
    const limited = await chat(key);
    expect(limited.headers.get('retry-after')).toBe('30');
    await refused(limited, 429, 'rate_limit_exceeded');
    await control.contracted.faults({ sharedQuotaExhausted: true, times: 1 });
    await refused(await chat(key), 429, 'shared_quota_exhausted');
    await control.contracted.expire('a');
    await refused(await chat(key), 402, 'subscription_expired');
    expect(await (await get('/account', key)).json()).toMatchObject({ state: 'expired' });
    expect((await one()).bundle.used).toBe(0);
  });

  it('serves and charges a request whose answer is malformed or never comes', async () => {
    const key = await account();
    await control.contracted.faults({ malformedBody: true, times: 1 });
    const bad = await chat(key, { max_tokens: 5 });
    expect(bad.status).toBe(200);
    await expect(bad.json()).rejects.toThrow();
    await control.contracted.faults({ timeout: true, times: 1 });
    await expect(chat(key, { max_tokens: 5 }, AbortSignal.timeout(200))).rejects.toThrow();
    expect((await one()).bundle.used).toBe(2 * (INPUT + 5));
    expect((await one()).inFlight).toBe(0);
  });

  it('cuts a stream after content and keeps only what was sent', async () => {
    const key = await account();
    await control.contracted.faults({ streamCut: { afterTokens: 3 }, times: 1 });
    const cut = await chat(key, { stream: true, max_tokens: 10 });
    await expect(cut.text()).rejects.toThrow();
    expect((await one()).bundle.used).toBe(INPUT + 3);
  });

  it('is emptied by the reset of both modes', async () => {
    const key = await account();
    await control.reset();
    await refused(await chat(key), 401, 'invalid_api_key');
    expect((await control.contracted.state()).accounts).toEqual([]);
  });
});
