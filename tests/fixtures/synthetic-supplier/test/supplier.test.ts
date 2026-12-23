import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startSyntheticSupplier, syntheticControl } from '../src/index.ts';
import type { SyntheticSupplier, WindowSpec } from '../src/index.ts';

const TOKEN = 'test-control-token-0123456789';
const T0 = '2030-01-01T00:00:00.000Z';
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
  await control.clock({ now: T0 });
});

const requests = (key: string, allowance: number, sizeSeconds = 60): WindowSpec => ({
  key,
  unit: 'REQUESTS',
  allowance,
  kind: 'FIXED',
  sizeSeconds,
});

async function key(id = 'a', extra: object = {}): Promise<string> {
  const [created] = await control.accounts({ accounts: [{ id, ...extra }] });
  return created!.apiKey;
}

const get = (path: string, apiKey: string) =>
  fetch(`${supplier.url}${path}`, { headers: { authorization: `Bearer ${apiKey}` } });

const chat = (apiKey: string, body: object = {}, signal?: AbortSignal) =>
  fetch(`${supplier.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'synthetic-chat',
      messages: [{ role: 'user', content: 'Hello there' }],
      ...body,
    }),
    ...(signal ? { signal } : {}),
  });

interface Completion {
  choices: { message: { content: string }; finish_reason: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(response.headers.get('x-muxai-synthetic')).toBe('true');
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe(code);
}

async function events(
  response: Response,
): Promise<{ data: Record<string, unknown>[]; done: boolean }> {
  const text = await response.text();
  const lines = text
    .split('\n\n')
    .filter(Boolean)
    .map((l) => l.replace(/^data: /, ''));
  return {
    data: lines.filter((l) => l !== '[DONE]').map((l) => JSON.parse(l) as Record<string, unknown>),
    done: lines.at(-1) === '[DONE]',
  };
}

const stateOf = async (id = 'a') =>
  (await control.state()).accounts.find((account) => account.id === id)!;

describe('chat completions', () => {
  it('answers deterministically, labelled synthetic, with usage and max_tokens', async () => {
    const apiKey = await key();
    expect(apiKey).toMatch(/^syn_a_[a-f0-9]+$/);
    const first = await chat(apiKey);
    expect(first.status).toBe(200);
    expect(first.headers.get('x-muxai-synthetic')).toBe('true');
    const a = (await first.json()) as Completion;
    const b = (await (await chat(apiKey)).json()) as Completion;
    expect(a.choices[0]!.message.content).toBe(b.choices[0]!.message.content);
    expect(a.choices[0]!.message.content).toContain('SYNTHETIC response');
    expect(a.choices[0]!.finish_reason).toBe('stop');
    expect(a.usage!.total_tokens).toBe(a.usage!.prompt_tokens + a.usage!.completion_tokens);

    const cut = (await (await chat(apiKey, { max_tokens: 5 })).json()) as Completion;
    expect(cut.usage!.completion_tokens).toBe(5);
    expect(cut.choices[0]!.finish_reason).toBe('length');
    expect(cut.choices[0]!.message.content).toHaveLength(20);
  });

  it('streams with usage in the final chunk and matches the non-streaming text', async () => {
    const apiKey = await key();
    const plain = (await (await chat(apiKey)).json()) as Completion;
    const response = await chat(apiKey, { stream: true });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('x-muxai-synthetic')).toBe('true');
    const stream = await events(response);
    expect(stream.done).toBe(true);
    const chunks = stream.data as unknown as {
      choices: { delta: { content?: string }; finish_reason: string | null }[];
      usage?: unknown;
    }[];
    expect(chunks.map((c) => c.choices[0]!.delta.content ?? '').join('')).toBe(
      plain.choices[0]!.message.content,
    );
    expect(chunks.at(-1)!.choices[0]!.finish_reason).toBe('stop');
    expect(chunks.at(-1)!.usage).toEqual(plain.usage);
  });

  it('omits usage for an estimated-only account but still counts it itself', async () => {
    const apiKey = await key('a', { estimatedOnly: true });
    expect(((await (await chat(apiKey)).json()) as Completion).usage).toBeUndefined();
    const stream = await events(await chat(apiKey, { stream: true }));
    expect(stream.data.some((c) => 'usage' in c)).toBe(false);
    expect((await stateOf()).outputTokens).toBeGreaterThan(0);
  });

  it('refuses a wrong key, a foreign model and a malformed request', async () => {
    const apiKey = await key('a', { models: ['synthetic-chat'] });
    await expectError(await chat('syn_a_wrong'), 401, 'invalid_api_key');
    await expectError(await chat(TOKEN), 401, 'invalid_api_key');
    await expectError(await chat(apiKey, { model: 'synthetic-other' }), 404, 'model_not_found');
    await expectError(await chat(apiKey, { model: 'gpt-4' }), 404, 'model_not_found');
    await expectError(await chat(apiKey, { messages: [] }), 400, 'invalid_request');
  });
});

describe('quota enforcement', () => {
  it('never passes a request limit under 150 parallel calls', async () => {
    const apiKey = await key('a', { windows: [requests('minute', 100)] });
    const statuses = await Promise.all(
      Array.from({ length: 150 }, async () => (await chat(apiKey)).status),
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(100);
    expect(statuses.filter((s) => s === 429)).toHaveLength(50);
    const state = await stateOf();
    expect(state.windows[0]).toMatchObject({ consumed: 100, peak: 100 });
    expect(state).toMatchObject({ accepted: 100, rejectedQuota: 50, inFlight: 0 });
  });

  it('shares a group token window across accounts and names the group in the 429', async () => {
    const sample = (await (await chat(await key(), { max_tokens: 10 })).json()) as Completion;
    const each = sample.usage!.total_tokens;
    await control.reset();
    await control.clock({ now: T0 });
    const shared: WindowSpec = {
      key: 'contract',
      unit: 'TOKENS_TOTAL',
      allowance: each * 10,
      kind: 'FIXED',
      sizeSeconds: 3600,
    };
    const created = await control.accounts({
      groups: [{ id: 'g', windows: [shared] }],
      accounts: ['a', 'b', 'c'].map((id) => ({ id, groupId: 'g' })),
    });
    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, i) => chat(created[i % 3]!.apiKey, { max_tokens: 10 })),
    );
    expect(responses.filter((r) => r.status === 200)).toHaveLength(10);
    const refused = responses.find((r) => r.status === 429)!;
    expect(refused.headers.get('x-quota-scope')).toBe('group');
    expect(refused.headers.get('x-quota-reset')).toBe('2030-01-01T01:00:00.000Z');
    await expectError(refused, 429, 'quota_exceeded');
    const group = (await control.state()).groups[0]!;
    expect(group.windows[0]).toMatchObject({ consumed: each * 10, peak: each * 10 });
  });

  it('limits one model without limiting another', async () => {
    const apiKey = await key('a', {
      windows: [{ ...requests('pro', 1), model: 'synthetic-pro' }],
    });
    expect((await chat(apiKey, { model: 'synthetic-pro' })).status).toBe(200);
    expect((await chat(apiKey, { model: 'synthetic-pro' })).status).toBe(429);
    expect((await chat(apiKey)).status).toBe(200);
  });

  it('resets fixed windows on their own anchors and frees rolling capacity', async () => {
    const apiKey = await key('a', {
      windows: [
        requests('minute', 1),
        { ...requests('later', 100, 300), anchor: '2030-01-01T00:02:00Z' },
      ],
    });
    const rolling = await key('r', {
      windows: [{ key: 'five', unit: 'REQUESTS', allowance: 2, kind: 'ROLLING', sizeSeconds: 300 }],
    });
    expect((await chat(apiKey)).status).toBe(200);
    const refused = await chat(apiKey);
    expect(refused.headers.get('x-quota-reset')).toBe('2030-01-01T00:01:00.000Z');
    expect(refused.headers.get('x-quota-scope')).toBe('account');

    expect((await chat(rolling)).status).toBe(200);
    await control.clock({ advanceSeconds: 100 });
    expect((await chat(rolling)).status).toBe(200);
    const full = await chat(rolling);
    expect(full.headers.get('x-quota-reset')).toBe('2030-01-01T00:05:00.000Z');
    expect((await chat(apiKey)).status).toBe(200);
    const usage = (await (await get('/v1/account/usage', apiKey)).json()) as {
      windows: { key: string; consumed: string; resetsAt: string }[];
    };
    expect(usage.windows.map((w) => w.resetsAt)).toEqual([
      '2030-01-01T00:02:00.000Z',
      '2030-01-01T00:02:00.000Z',
    ]);
    await control.clock({ advanceSeconds: 200 });
    expect((await chat(rolling)).status).toBe(200);
    expect((await chat(rolling)).status).toBe(429);
  });

  it('enforces account and group concurrency', async () => {
    const created = await control.accounts({
      groups: [{ id: 'g', concurrency: 3 }],
      accounts: [
        { id: 'a', groupId: 'g', concurrency: 2 },
        { id: 'b', groupId: 'g' },
      ],
    });
    await control.faults({ chunkDelayMs: 5 });
    const responses = await Promise.all(
      [0, 0, 0, 1, 1].map((i) => chat(created[i]!.apiKey, { stream: true, max_tokens: 20 })),
    );
    const scopes = responses.map((r) => (r.status === 429 ? r.headers.get('x-quota-scope') : 'ok'));
    await Promise.all(responses.map((r) => r.text()));
    expect(scopes.filter((s) => s === 'ok')).toHaveLength(3);
    const state = await control.state();
    expect(state.accounts[0]!.peakInFlight).toBeLessThanOrEqual(2);
    expect(state.groups[0]).toMatchObject({ peakInFlight: 3, inFlight: 0 });
  });

  it('keeps consumption when an account is registered again with the same key', async () => {
    const spec = { id: 'a', secret: 'fixed-secret', windows: [requests('minute', 1)] };
    const [one] = await control.accounts({ accounts: [spec] });
    expect((await chat(one!.apiKey)).status).toBe(200);
    const [two] = await control.accounts({ accounts: [spec] });
    expect(two!.apiKey).toBe('syn_a_fixed-secret');
    expect((await chat(two!.apiKey)).status).toBe(429);
  });
});

describe('account, usage and expiry', () => {
  it('reports plan, windows, shared flag and model', async () => {
    const [created] = await control.accounts({
      groups: [{ id: 'g', windows: [requests('weekly', 50, 604800)] }],
      accounts: [
        {
          id: 'a',
          groupId: 'g',
          plan: 'synthetic-pro',
          expiresAt: '2030-02-01T00:00:00Z',
          windows: [{ ...requests('minute', 5), model: 'synthetic-chat' }],
          cost: { termPrice: '200.00', currency: 'USD', termDays: 30 },
        },
      ],
    });
    await chat(created!.apiKey);
    const info = await (await get('/v1/account', created!.apiKey)).json();
    expect(info).toMatchObject({ synthetic: true, plan: 'synthetic-pro', state: 'active' });
    const usage = (await (await get('/v1/account/usage', created!.apiKey)).json()) as object;
    expect(usage).toMatchObject({
      reportedAt: T0,
      windows: [
        {
          key: 'minute',
          unit: 'REQUESTS',
          allowance: '5',
          consumed: '1',
          shared: false,
          model: 'synthetic-chat',
        },
        { key: 'weekly', allowance: '50', consumed: '1', shared: true },
      ],
    });
    expect((await stateOf()).accepted).toBe(1); // the two reads consumed nothing
  });

  it('expires with 402 but still describes the account', async () => {
    const apiKey = await key();
    await control.expire('a');
    await expectError(await chat(apiKey), 402, 'subscription_expired');
    expect(await (await get('/v1/account', apiKey)).json()).toMatchObject({ state: 'expired' });
  });

  it('can have no usage report, an outage or a delayed one', async () => {
    const none = await key('n', { usageReport: false });
    await expectError(await get('/v1/account/usage', none), 404, 'usage_report_unavailable');

    const apiKey = await key('a', { windows: [requests('hour', 100, 3600)] });
    await control.faults({ accountId: 'a', usageReportOutage: true });
    await expectError(await get('/v1/account/usage', apiKey), 503, 'temporarily_unavailable');
    expect((await chat(apiKey)).status).toBe(200);

    await control.faults({ accountId: 'a', usageReportDelayMs: 60_000 });
    await control.clock({ advanceSeconds: 90 });
    await chat(apiKey);
    const late = (await (await get('/v1/account/usage', apiKey)).json()) as {
      reportedAt: string;
      windows: { consumed: string }[];
    };
    expect(late.reportedAt).toBe('2030-01-01T00:00:30.000Z');
    expect(late.windows[0]!.consumed).toBe('1');
    expect((await stateOf()).windows[0]!.consumed).toBe(2);
  });
});

describe('faults', () => {
  it('injects 5xx a set number of times, an even error rate and 429', async () => {
    const apiKey = await key();
    await control.faults({ accountId: 'a', serverError: 500, times: 1 });
    await expectError(await chat(apiKey), 500, 'temporarily_unavailable');
    expect((await chat(apiKey)).status).toBe(200);

    await control.faults({ errorRate: 0.5 });
    await control.faults({ accountId: 'a' });
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await chat(apiKey)).status);
    expect(statuses).toEqual([200, 503, 200, 503]);

    await control.faults({ rateLimit: { scope: 'group', resetSeconds: 30 } });
    const limited = await chat(apiKey);
    expect(limited.headers.get('x-quota-scope')).toBe('group');
    expect(limited.headers.get('x-quota-reset')).toBe('2030-01-01T00:00:30.000Z');
    await expectError(limited, 429, 'quota_exceeded');
  });

  it('injects authentication failure and policy restriction per account', async () => {
    const apiKey = await key();
    const other = await key('b');
    await control.faults({ accountId: 'a', authFailure: true });
    await expectError(await chat(apiKey), 401, 'invalid_api_key');
    await expectError(await get('/v1/account', apiKey), 401, 'invalid_api_key');
    expect((await chat(other)).status).toBe(200);
    await control.faults({ accountId: 'a', policyRestriction: true });
    await expectError(await chat(apiKey), 403, 'policy_restricted');
    await expectError(await get('/v1/account/usage', apiKey), 403, 'policy_restricted');
    expect((await stateOf()).accepted).toBe(0);
  });

  it('adds latency inside the range', async () => {
    const apiKey = await key();
    await control.faults({ latencyMs: { min: 80, max: 120 } });
    const started = performance.now();
    await chat(apiKey);
    expect(performance.now() - started).toBeGreaterThanOrEqual(75);
  });

  it('cuts a stream midway, without a finish reason, and counts only what was sent', async () => {
    const apiKey = await key('a', { concurrency: 1 });
    await control.faults({ midStreamCut: { afterTokens: 3 }, times: 1 });
    const response = await chat(apiKey, { stream: true });
    const decoder = new TextDecoder();
    let text = '';
    await expect(
      (async () => {
        for await (const part of response.body!) text += decoder.decode(part as Uint8Array);
      })(),
    ).rejects.toThrow();
    expect(text.match(/"content"/g)).toHaveLength(3);
    expect(text).not.toContain('[DONE]');
    expect(await stateOf()).toMatchObject({ outputTokens: 3, inFlight: 0 });
    expect((await chat(apiKey)).status).toBe(200);
  });

  it('frees the slot and the unsent tokens when the caller aborts', async () => {
    const apiKey = await key('a', { concurrency: 1, responseTokens: 500 });
    await control.faults({ chunkDelayMs: 5 });
    const abort = new AbortController();
    const response = await chat(apiKey, { stream: true }, abort.signal);
    await response.body!.getReader().read();
    abort.abort();
    await expect.poll(async () => (await stateOf()).inFlight).toBe(0);
    expect((await stateOf()).outputTokens).toBeLessThan(500);
  });
});

describe('safety', () => {
  it('requires the control token on every control route', async () => {
    const apiKey = await key();
    for (const token of ['', 'wrong-token-0123456789', apiKey]) {
      for (const [method, route] of [
        ['GET', 'state'],
        ['POST', 'reset'],
        ['POST', 'accounts'],
        ['POST', 'clock'],
        ['POST', 'faults'],
        ['POST', 'expire'],
      ]) {
        const response = await fetch(`${supplier.url}/__control/${route}`, {
          method: method!,
          headers: { authorization: `Bearer ${token}` },
        });
        await expectError(response, 401, 'control_unauthorized');
      }
    }
    const state = JSON.stringify(await control.state());
    expect(state).not.toContain(apiKey.split('_')[2]);
  });

  it('marks unknown routes as synthetic and rejects bad control input', async () => {
    await expectError(await get('/v1/models', 'x'), 404, 'not_found');
    await expect(control.accounts({ accounts: [{ id: 'a b' }] })).rejects.toThrow('HTTP 400');
    await expect(control.accounts({ accounts: [{ id: 'a', models: ['gpt-4'] }] })).rejects.toThrow(
      'synthetic-',
    );
    await expect(control.faults({ serverError: 200 })).rejects.toThrow('HTTP 400');
  });

  it('refuses any host that is not loopback', async () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.test']) {
      await expect(startSyntheticSupplier({ host })).rejects.toThrow('loopback only');
    }
  });

  it('CLI refuses live mode and a public host', () => {
    const cli = path.join(import.meta.dirname, '../src/cli.ts');
    const live = spawnSync(process.execPath, [cli, '--port', '4149'], {
      env: { ...process.env, MUXAI_MODE: 'live' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(live.status).toBe(1);
    expect(live.stderr).toContain('never runs in live mode');
    const open = spawnSync(process.execPath, [cli, '--port', '4149', '--host', '0.0.0.0'], {
      env: { ...process.env, MUXAI_MODE: 'demo' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(open.status).toBe(1);
    expect(open.stderr).toContain('loopback only');
  });
});
