// Asynchronous batches: life cycle, isolation, encryption at rest, exactly-once execution.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BatchService } from '../../src/domains/gateway/batch/batch.service.ts';
import { RateLimitService } from '../../src/domains/gateway/limits/rate-limit.service.ts';
import { API_KEY, startHarness, type Harness } from './harness.ts';

const HOUR = 3_600_000;
let h: Harness;
let batches: BatchService;
beforeAll(async () => {
  h = await startHarness();
  batches = h.app.get(BatchService);
});
afterAll(() => h.app.close());
beforeEach(async () => {
  await h.prisma.gatewayBatch.deleteMany();
  await h.prisma.gatewayRateLimitRule.deleteMany();
  h.app.get(RateLimitService).invalidate();
  h.billing.reset();
  await h.resetRedis();
  h.fakes.now = null;
  h.fakes.inactiveMembers.clear();
  h.fakes.inactiveKeys.clear();
  h.fakes.enqueued.length = 0;
});

interface Batch {
  id: string;
  status: string;
  request_counts: { total: number; completed: number; failed: number; cancelled: number };
}
const call = async <T = Batch>(
  method: 'GET' | 'POST',
  path: string,
  payload?: object,
  key = API_KEY,
  headers: Record<string, string> = {},
) => {
  const res = await h.app.inject({
    method,
    url: `/v1/batches${path}`,
    headers: { authorization: `Bearer ${key}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, text: res.payload, json: () => res.json<T>() };
};
const item = (custom_id: string, content = 'Hello') => ({
  custom_id,
  body: { model: 'muxai-demo-large', max_tokens: 50, messages: [{ role: 'user', content }] },
});
const create = async (requests: object[], endpoint = '/v1/chat/completions') => {
  const res = await call('POST', '', { endpoint, requests });
  expect(res.status).toBe(200);
  return res.json();
};
const get = async (id: string) => (await call('GET', `/${id}`)).json();
const results = async (id: string) =>
  (await call('GET', `/${id}/results`)).text
    .split('\n')
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          custom_id: string;
          response: { status_code: number; request_id: string; body: unknown } | null;
          error: { code: string } | null;
        },
    );

describe('life cycle', () => {
  it('runs every item once with its own settlement and keeps content encrypted', async () => {
    const batch = await create([
      item('a', 'needle-in-request'),
      item('b', '[[demo:error]] x'),
      item('c'),
    ]);
    expect(batch).toMatchObject({ status: 'in_progress', request_counts: { total: 3 } });
    expect(h.fakes.enqueued).toEqual(['gateway.batches']);
    const stored = await h.prisma.gatewayBatchItem.findMany({ where: { batchId: batch.id } });
    for (const row of stored)
      expect(Buffer.from(row.request ?? []).toString('latin1')).not.toContain('needle');
    expect(h.billing.authorized).toHaveLength(0);

    await Promise.all([batches.runWaiting(), batches.runWaiting()]);
    expect(await get(batch.id)).toMatchObject({
      status: 'completed',
      request_counts: { total: 3, completed: 2, failed: 1, cancelled: 0 },
    });
    expect(h.billing.authorized).toHaveLength(3);
    expect(h.billing.authorized.every(({ surface }) => surface === 'batch')).toBe(true);
    expect(h.billing.settled.length + h.billing.released.length).toBe(3);
    const lines = await results(batch.id);
    expect(lines.map((line) => line.custom_id)).toEqual(['a', 'b', 'c']);
    expect(lines[0]?.response).toMatchObject({
      status_code: 200,
      body: { object: 'chat.completion' },
    });
    expect(lines[1]?.response?.status_code).toBeGreaterThanOrEqual(500);
    const after = await h.prisma.gatewayBatchItem.findMany({ where: { batchId: batch.id } });
    expect(after.every((row) => row.request === null && row.response !== null)).toBe(true);
    expect(Buffer.from(after[0]?.response ?? []).toString('latin1')).not.toContain('completion');
    expect(await batches.runWaiting()).toBeUndefined();
    expect(h.billing.authorized).toHaveLength(3);
  });

  it('serves the other endpoints', async () => {
    const message = { ...item('m').body };
    const cases = [
      ['/v1/responses', { model: 'muxai-demo-large', input: 'Hi' }, { object: 'response' }],
      ['/v1/messages', message, { type: 'message' }],
      ['/v1/embeddings', { model: 'muxai-demo-embed', input: 'Hi' }, { object: 'list' }],
    ] as const;
    for (const [endpoint, body, expected] of cases) {
      const { id } = await create([{ custom_id: 'x', body }], endpoint);
      await batches.runWaiting();
      expect((await results(id))[0]?.response).toMatchObject({ status_code: 200, body: expected });
    }
  });

  it('refuses a batch with one bad request and stores nothing', async () => {
    const bad = { custom_id: 'b', body: { model: 'x', messages: [] } };
    const cases = [
      [item('a'), bad],
      [item('a'), item('a')],
      [{ ...item('a'), body: { ...item('a').body, stream: true } }],
      [],
    ];
    for (const requests of cases) {
      const res = await call('POST', '', { endpoint: '/v1/chat/completions', requests });
      expect(res.status).toBe(400);
    }
    const res = await call('POST', '', { endpoint: '/v1/chat/completions', requests: cases[0] });
    expect(res.text).toContain('requests[1].body.messages');
    expect((await call('POST', '', { endpoint: '/v1/files', requests: [item('a')] })).status).toBe(
      400,
    );
    expect(await h.prisma.gatewayBatch.count()).toBe(0);
  });
});

describe('stopping', () => {
  it('cancels what has not started', async () => {
    const { id } = await create([item('a'), item('b')]);
    expect((await call('POST', `/${id}/cancel`)).json()).toMatchObject({
      status: 'cancelled',
      request_counts: { cancelled: 2 },
    });
    await batches.runWaiting();
    expect(h.billing.authorized).toHaveLength(0);
    expect((await results(id)).map((line) => line.error?.code)).toEqual(['cancelled', 'cancelled']);
    expect(await h.prisma.gatewayBatchItem.count({ where: { request: { not: null } } })).toBe(0);
  });

  it('stops when the key is revoked or its owner loses access', async () => {
    const first = await create([item('a')]);
    await h.fakes.deliver({ type: 'apikey.revoked', workspaceId: 'ws_1', apiKeyId: 'key_1' });
    expect((await get(first.id)).status).toBe('cancelled');
    const second = await create([item('a')]);
    h.fakes.inactiveMembers.add('user_1');
    await batches.runWaiting();
    expect((await results(second.id))[0]?.response?.status_code).toBe(403);
    expect(h.billing.authorized).toHaveLength(0);
  });

  it('cancels waiting items of a key that expired or was revoked without the event arriving', async () => {
    const mine = [await create([item('a'), item('b')]), await create([item('c')])];
    const other = await call(
      'POST',
      '',
      { endpoint: '/v1/chat/completions', requests: [item('d')] },
      `${API_KEY}_two`,
    );
    h.fakes.inactiveKeys.add('key_1');
    await batches.runWaiting();
    for (const { id } of mine) {
      const stopped = await get(id);
      expect(stopped.status).toBe('cancelled');
      expect(stopped.request_counts.cancelled).toBe(stopped.request_counts.total);
      expect((await results(id)).every((line) => line.error?.code === 'cancelled')).toBe(true);
    }
    // Only the item of the other key ran.
    expect(h.billing.authorized.map(({ principal }) => principal)).toEqual([
      expect.objectContaining({ apiKeyId: 'key_two' }),
    ]);
    expect(h.billing.settled).toHaveLength(1);
    const left = await h.prisma.gatewayBatchItem.count({ where: { request: { not: null } } });
    expect(left).toBe(0);
    expect(
      (await call('GET', `/${other.json().id}`, undefined, `${API_KEY}_two`)).json(),
    ).toMatchObject({ status: 'completed' });
  });

  it('waits at a rate limit instead of failing, and expires after a day', async () => {
    h.fakes.now = new Date('2026-06-01T00:00:00.000Z');
    await h.prisma.gatewayRateLimitRule.create({
      data: { scope: 'WORKSPACE', window: '1m', maxRequests: 1n, platform: true },
    });
    const { id } = await create([item('a'), item('b'), item('c')]);
    await batches.runWaiting();
    expect(await get(id)).toMatchObject({
      status: 'in_progress',
      request_counts: { completed: 1 },
    });
    h.fakes.now = new Date(h.fakes.now.getTime() + 120_000);
    await batches.runWaiting();
    expect((await get(id)).request_counts).toMatchObject({ completed: 2, failed: 0 });
    h.fakes.now = new Date(h.fakes.now.getTime() + 25 * HOUR);
    await batches.runWaiting();
    expect(await get(id)).toMatchObject({
      status: 'completed',
      request_counts: { completed: 2, cancelled: 1 },
    });
  });

  it('fails an item larger than the whole token limit at once, although tokens are in use', async () => {
    await h.prisma.gatewayRateLimitRule.create({
      data: { scope: 'WORKSPACE', window: '1m', maxTokens: 1_000n, platform: true },
    });
    const body = {
      model: 'muxai-demo-large',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'Hi' }],
    };
    const { id } = await create([
      { custom_id: 'fits', body },
      { custom_id: 'never', body: { ...body, max_tokens: 2_000 } },
    ]);
    await batches.runWaiting();
    expect(await get(id)).toMatchObject({
      status: 'completed',
      request_counts: { completed: 1, failed: 1 },
    });
    expect((await results(id))[1]?.response).toMatchObject({ status_code: 429 });
  });

  it('never repeats an interrupted item and deletes results after three days', async () => {
    const { id } = await create([item('a')]);
    await h.prisma.gatewayBatchItem.updateMany({
      data: { status: 'RUNNING', requestId: 'req_lost', startedAt: new Date(Date.now() - HOUR) },
    });
    await batches.runWaiting();
    expect(h.billing.authorized).toHaveLength(0);
    expect((await results(id))[0]?.error).toMatchObject({
      code: 'interrupted',
      request_id: 'req_lost',
    });
    h.fakes.now = new Date(Date.now() + 73 * HOUR);
    await batches.runWaiting();
    expect((await call('GET', `/${id}/results`)).status).toBe(404);
    expect(await h.prisma.gatewayBatchItem.count({ where: { response: { not: null } } })).toBe(0);
  });
});

describe('isolation', () => {
  it('shows a batch only to the key that created it', async () => {
    const { id } = await create([item('a')]);
    await create([item('b')]);
    const other = `${API_KEY}_two`;
    for (const [method, path] of [
      ['GET', `/${id}`],
      ['GET', `/${id}/results`],
      ['POST', `/${id}/cancel`],
      ['GET', `?after=${id}`],
    ] as const) {
      expect((await call(method, path, undefined, other)).status).toBe(404);
    }
    const list = await call<{ data: Batch[]; has_more: boolean }>('GET', '?limit=1');
    expect(list.json()).toMatchObject({ has_more: true });
    const next = await call<{ data: Batch[] }>('GET', `?after=${list.json().data[0]?.id}`);
    expect(next.json().data.map((batch) => batch.id)).toEqual([id]);
    expect((await call<{ data: Batch[] }>('GET', '', undefined, other)).json().data).toEqual([]);
    expect((await get(id)).status).toBe('in_progress');
  });
});

describe('Idempotency-Key', () => {
  const post = (requests: object[], idempotencyKey: string, key = API_KEY) =>
    call('POST', '', { endpoint: '/v1/chat/completions', requests }, key, {
      'idempotency-key': idempotencyKey,
    });

  it('answers a repeated request with the first batch, also in parallel and after it ran', async () => {
    const requests = [item('a'), item('b')];
    const answers = await Promise.all([1, 2, 3, 4].map(() => post(requests, 'order-7')));
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200]);
    const ids = new Set(answers.map((res) => res.json().id));
    expect(ids.size).toBe(1);
    expect(await h.prisma.gatewayBatchItem.count()).toBe(2);
    await batches.runWaiting();
    expect((await post(requests, 'order-7')).json()).toMatchObject({
      id: [...ids][0],
      status: 'completed',
    });
    await batches.runWaiting();
    expect(h.billing.settled).toHaveLength(2);
  });

  it('belongs to one API key, and refuses other content and unusable keys', async () => {
    const first = await post([item('a')], 'k');
    const second = await post([item('a')], 'k', `${API_KEY}_two`);
    expect(second.status).toBe(200);
    expect(second.json().id).not.toBe(first.json().id);
    for (const [requests, key] of [
      [[item('b')], 'k'],
      [[item('a'), item('b')], 'k'],
      [[item('a')], 'x'.repeat(256)],
      [[item('a')], 'with space'],
    ] as const) {
      const res = await post([...requests], key);
      expect(res.status).toBe(400);
      expect(res.text).toContain('Idempotency-Key');
    }
    expect(await h.prisma.gatewayBatch.count()).toBe(2);
  });
});
