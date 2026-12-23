// `Idempotency-Key` on the synchronous endpoints, with billing faked. The charge itself is checked
// with real billing in real-modules.test.ts and with real supply in ../supply/routing/slice.test.ts.
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '@muxai/config';
import { BillingError } from '@muxai/contracts';
import { ENV } from '../../src/common/tokens.ts';
import { InterruptedRequestsJob } from '../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { RETENTION_JOB, RetentionJob } from '../../src/domains/gateway/jobs/retention.job.ts';
import { canonical } from '../../src/domains/gateway/idempotency.service.ts';
import { API_KEY, sseFrames, startHarness, waitFor, type Harness } from './harness.ts';

const HOUR = 3_600_000;
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.app.close());
beforeEach(async () => {
  h.billing.reset();
  h.fakes.now = null;
  await h.resetRedis();
});

const say = (content: string) => ({ messages: [{ role: 'user', content }] });
const send = (key: string, body: object = {}, headers: Record<string, string> = {}) =>
  h.chat({ max_tokens: 50, ...body }, { 'idempotency-key': key, ...headers });
type Response = Awaited<ReturnType<typeof send>>;
const idOf = (res: Response) => String(res.headers['x-request-id']);
const codeOf = (res: Response) => res.json<{ error: { code: string } }>().error.code;
const requests = () => h.prisma.gatewayRequest.count();
const update = (id: string, data: object) =>
  h.prisma.gatewayRequest.update({ where: { id }, data });

function expectReplay(res: Response, original: string, status: string, charge?: string): void {
  expect(res.statusCode, res.payload).toBe(409);
  expect(codeOf(res)).toBe('idempotency_request_completed');
  expect(res.headers).toMatchObject({
    'x-request-id': original,
    'x-muxai-original-request-id': original,
    'x-muxai-original-status': status,
    'x-should-retry': 'false',
  });
  expect(res.headers['x-muxai-original-charge-nano-usd']).toBe(charge);
}

describe('a repeated request', () => {
  it('is answered with the first one: its ID and charge, and nothing new happens', async () => {
    const key = randomUUID();
    const first = await send(key);
    expect(first.statusCode).toBe(200);
    const before = await requests();
    // The order of the fields and white space do not make another request.
    const again = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: `Bearer ${API_KEY}`,
        'idempotency-key': key,
        'content-type': 'application/json',
      },
      payload:
        '{ "messages": [{"content":"Hello","role":"user"}],\n "max_tokens":50, "model":"muxai-demo-large"}',
    });
    expectReplay(again, idOf(first), 'completed', '1');
    expect(h.billing.authorized).toHaveLength(1);
    expect(h.billing.settled).toHaveLength(1);
    expect(await requests()).toBe(before);
  });

  it.each([
    ['another body', { max_tokens: 51 }, {}],
    ['a stream instead', { stream: true }, {}],
    ['another API key of the workspace', {}, { authorization: `Bearer ${API_KEY}_2` }],
  ])('is refused with %s', async (_name, body, headers) => {
    const key = randomUUID();
    const first = await send(key);
    const res = await send(key, body, headers);
    expect(res.statusCode).toBe(422);
    expect(codeOf(res)).toBe('idempotency_key_reused');
    expect(res.headers['x-should-retry']).toBe('false');
    expect(`${res.payload}${inspect(res.headers)}`).not.toContain(idOf(first));
    expect(h.billing.authorized).toHaveLength(1);
  });

  it('is found by every dialect, in its own error format', async () => {
    const headers = { authorization: `Bearer ${API_KEY}` };
    const model = 'muxai-demo-large';
    for (const [url, payload] of [
      ['/v1/responses', { model, input: 'Hello' }],
      ['/v1/embeddings', { model: 'muxai-demo-embed', input: 'Hello' }],
      ['/v1/messages', { model, max_tokens: 50, ...say('Hello') }],
      [
        `/v1beta/models/${model}:generateContent`,
        { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] },
      ],
    ] as const) {
      const post = () =>
        h.app.inject({
          method: 'POST',
          url,
          headers: { ...headers, 'idempotency-key': `dialects-${url}` },
          payload,
        });
      await h.prisma.gatewayIdempotencyKey.deleteMany();
      const first = await post();
      expect(first.statusCode, `${url}: ${first.payload}`).toBe(200);
      const again = await post();
      expect(again.statusCode, url).toBe(409);
      expect(again.headers['x-muxai-original-request-id']).toBe(idOf(first));
      expect(again.headers['x-request-id']).toBe(idOf(first));
      const error = again.json<{ error: { status?: string; type?: string } }>();
      if (url.startsWith('/v1beta')) expect(error.error.status).toBe('ABORTED');
      else expect(error.error.type).toBe('invalid_request_error');
      if (url === '/v1/messages') expect(error).toMatchObject({ request_id: idOf(first) });
    }
    expect(h.billing.settled).toHaveLength(4);
  });

  it('does not share a key between endpoints', async () => {
    const key = randomUUID();
    await send(key, say('Hello'));
    const other = await h.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${API_KEY}`, 'idempotency-key': key },
      payload: { model: 'muxai-demo-large', max_tokens: 50, ...say('Hello') },
    });
    expect(other.statusCode).toBe(422);
  });

  it('refuses a key it cannot use, and works without one', async () => {
    for (const key of ['', 'with space', 'x'.repeat(256)]) {
      const res = await send(key);
      expect(res.statusCode, key).toBe(400);
      expect(res.json()).toMatchObject({ error: { param: 'Idempotency-Key' } });
    }
    expect(h.billing.authorized).toEqual([]);
    const [a, b] = [await h.chat({}), await h.chat({})];
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(h.billing.settled).toHaveLength(2);
  });
});

describe('duplicates at the same time', () => {
  it('run once: 20 in parallel, one hold, one dispatch', async () => {
    const key = randomUUID();
    const before = await requests();
    const all = await Promise.all(
      Array.from({ length: 20 }, () => send(key, say('Hi [[demo:latency=400]]'))),
    );
    const served = all.filter(({ statusCode }) => statusCode === 200);
    expect(served).toHaveLength(1);
    for (const res of all) {
      if (res === served[0]) continue;
      expect(res.statusCode).toBe(409);
      expect(codeOf(res)).toBe('idempotency_request_in_progress');
      expect(res.headers['retry-after']).toBe('1');
    }
    expect(h.billing.authorized).toHaveLength(1);
    expect(h.billing.settled).toHaveLength(1);
    expect(await requests()).toBe(before + 1);
    expect(await h.prisma.gatewayAttempt.count({ where: { requestId: idOf(served[0]!) } })).toBe(1);
  });

  it('are refused while an answer is streamed, and get its outcome afterwards', async () => {
    const key = randomUUID();
    const body = { ...say('Hi [[demo:chunk_delay=60]]'), stream: true };
    const streaming = send(key, body);
    await waitFor(() => h.billing.authorized.length === 1);
    const during = await send(key, body);
    // A real status and JSON, not an event stream.
    expect(during.statusCode).toBe(409);
    expect(codeOf(during)).toBe('idempotency_request_in_progress');
    const first = await streaming;
    expect(sseFrames(first.payload).at(-1)).toBe('[DONE]');
    expectReplay(await send(key, body), idOf(first), 'completed', '1');
    expect(h.billing.settled).toHaveLength(1);
  });

  it('get the charge of a stream that broke after content', async () => {
    const key = randomUUID();
    const body = { ...say('Hi [[demo:partial_error]]'), stream: true };
    const first = await send(key, body);
    expect(first.payload).toContain('"error"');
    expectReplay(await send(key, body), idOf(first), 'partial', '1');
  });
});

describe('a key is free again', () => {
  it('when the first request was refused, by validation, limits or billing', async () => {
    const key = randomUUID();
    expect((await send(key, { max_tokens: 10_000_000 })).statusCode).toBe(400);
    h.billing.refuseWith = new BillingError('INSUFFICIENT_CREDIT', 'no credit');
    expect((await send(key)).statusCode).toBe(402);
    h.billing.refuseWith = null;
    const res = await send(key);
    expect(res.statusCode).toBe(200);
    expectReplay(await send(key), idOf(res), 'completed', '1');
  });

  it('when no provider was reached: nothing was delivered and the hold was given back', async () => {
    const key = randomUUID();
    const body = say('Hi [[demo:connection_error]]');
    for (let i = 1; i <= 2; i += 1) {
      expect((await send(key, body)).statusCode).toBeGreaterThanOrEqual(500);
      expect(h.billing.released).toHaveLength(i);
      await h.resetRedis();
    }
    expect(h.billing.settled).toEqual([]);
  });

  it('after 24 hours, and the expired one is removed by the job', async () => {
    const key = randomUUID();
    const first = await send(key);
    h.fakes.now = new Date(Date.now() + 25 * HOUR);
    const later = await send(key, { max_tokens: 20 });
    expect(later.statusCode).toBe(200);
    expect(idOf(later)).not.toBe(idOf(first));
    const kept = await h.prisma.gatewayIdempotencyKey.count({ where: { requestId: idOf(later) } });
    expect(kept).toBe(1);
    h.fakes.now = new Date(Date.now() + 26 * HOUR);
    await h.app.get(RetentionJob).run();
    const left = await h.prisma.gatewayIdempotencyKey.findMany();
    expect(left.map(({ requestId }) => requestId)).toEqual([idOf(later)]);
  });
});

describe('a key whose outcome is open', () => {
  it('waits for a settlement that is not confirmed yet', async () => {
    const key = randomUUID();
    h.billing.settleFailures = 3;
    const first = await send(key);
    expect(first.statusCode).toBe(200);
    expect(codeOf(await send(key))).toBe('idempotency_request_in_progress');
    expect(h.billing.authorized).toHaveLength(1);
  });

  it('is never run again after a hold was parked, or the process died', async () => {
    const key = randomUUID();
    const first = await send(key);
    const id = idOf(first);
    // As billing answers when a provider went silent: nothing charged, nothing given back.
    await update(id, { status: 'FAILED', charged: null });
    expectReplay(await send(key), id, 'failed');

    // The process died in the middle: the record is as it was left.
    await update(id, {
      status: 'PENDING',
      settlement: 'HELD',
      completedAt: null,
      dispatchedAt: new Date(Date.now() - 24 * HOUR + 60_000),
    });
    expect(codeOf(await send(key))).toBe('idempotency_request_in_progress');
    await h.app.get(InterruptedRequestsJob).run();
    const res = await send(key);
    expectReplay(res, id, 'interrupted');
    expect(res.payload).toContain('not known what the model did');
    expect(h.billing.authorized).toHaveLength(1);
  });

  it('is free when the process died before anything was dispatched', async () => {
    const key = randomUUID();
    const id = idOf(await send(key));
    const createdAt = new Date(Date.now() - 24 * HOUR);
    await update(id, { status: 'PENDING', settlement: 'NONE', dispatchedAt: null, createdAt });
    expect(codeOf(await send(key))).toBe('idempotency_request_in_progress');
    await h.app.get(InterruptedRequestsJob).run();
    expect((await send(key)).statusCode).toBe(200);
  });
});

describe('what is stored', () => {
  it('neither key, body nor answer, only hashes, IDs and times', async () => {
    const key = `secret-key-${randomUUID()}`;
    const res = await send(key, say('a very private question'));
    const row = await h.prisma.gatewayIdempotencyKey.findFirstOrThrow({
      where: { requestId: idOf(res) },
    });
    expect(row).toEqual({
      workspaceId: 'ws_1',
      keyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      requestId: idOf(res),
      createdAt: expect.any(Date),
      expiresAt: new Date(row.createdAt.getTime() + 24 * HOUR),
    });
  });

  it('compares bodies by content', () => {
    expect(canonical({ b: [{ d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[{"c":2,"d":1}]}');
    expect(canonical({ a: [1, 2] })).not.toBe(canonical({ a: [2, 1] }));
    expect(canonical(JSON.parse('{"__proto__":{"x":1}}'))).toBe('{"__proto__":{"x":1}}');
    expect(canonical(undefined)).toBe('');
  });
});

describe('retention', () => {
  it('removes old decisions, except those an open incident refers to', async () => {
    await h.prisma.$executeRawUnsafe('TRUNCATE supply_routing_decisions, supply_incidents');
    const old = new Date(
      Date.now() - (h.app.get<Env>(ENV).ROUTING_DECISION_RETENTION_DAYS + 1) * 24 * HOUR,
    );
    const decision = (requestId: string, createdAt: Date) => ({
      requestId,
      workspaceId: 'ws_1',
      modelId: 'm',
      surface: 'api',
      outcome: 'SERVED' as const,
      hybridPolicy: 'SUBSCRIPTION_PREFERRED',
      poolPolicies: [],
      candidates: [],
      attempts: 1,
      failovers: 0,
      createdAt,
    });
    await h.prisma.supplyRoutingDecision.createMany({
      data: [
        ...['old', 'open', 'acknowledged', 'resolved'].map((id) => decision(id, old)),
        decision('recent', new Date()),
      ],
    });
    const incident = { failureClass: 'AUTHENTICATION', code: 'x', detail: 'x' };
    const seen = { openedAt: old, lastSeenAt: old };
    await h.prisma.supplyIncident.createMany({
      data: [
        { ...incident, ...seen, requestId: 'open', openKey: '1' },
        {
          ...incident,
          ...seen,
          requestId: 'acknowledged',
          openKey: '2',
          status: 'ACKNOWLEDGED',
          acknowledgedByUserId: 'u',
        },
        {
          ...incident,
          ...seen,
          requestId: 'resolved',
          status: 'RESOLVED',
          resolvedAt: old,
          resolvedByUserId: 'u',
        },
      ],
    });
    await h.app.get(RetentionJob).run();
    const left = await h.prisma.supplyRoutingDecision.findMany();
    expect(left.map(({ requestId }) => requestId).sort()).toEqual([
      'acknowledged',
      'open',
      'recent',
    ]);
    await h.prisma.$executeRawUnsafe('TRUNCATE supply_routing_decisions, supply_incidents');
  });

  it('runs in the worker only', () => {
    for (const [role, expected] of [
      ['api', []],
      ['worker', [RETENTION_JOB]],
    ] as const) {
      const names: string[] = [];
      const jobs = { register: (name: string) => names.push(name), schedule: () => undefined };
      const unused = null as never;
      new RetentionJob(role as never, jobs as never, unused, unused, unused).onModuleInit();
      expect(names).toEqual(expected);
    }
  });
});
