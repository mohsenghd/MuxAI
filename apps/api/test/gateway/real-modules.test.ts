// The gateway against the real identity and billing domains: nothing is faked except the supplier.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Redis } from 'ioredis';
import { loadEnv } from '@muxai/config';
import { CLOCK, emptyUsage, GATEWAY_CLIENT, ROUTE_COST_PORT } from '@muxai/contracts';
import type {
  CanonicalMediaRequest,
  CanonicalStreamEvent,
  GatewayClient,
  RouteCostPort,
  SessionPrincipal,
} from '@muxai/contracts';
import { customerCharge, supplierCost } from '@muxai/billing';
import { DEMO_MODELS } from '@muxai/gateway';
import { chunk, startMockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
// Points DATABASE_URL at the private test database.
import { sseFrames, waitFor } from './harness.ts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ENV, REDIS } from '../../src/common/tokens.ts';
import { ReservationsService } from '../../src/domains/billing/charging/reservations.service.ts';
import { RequestChargeService } from '../../src/domains/billing/charging/request-charge.service.ts';
import type { RequestCharge } from '../../src/domains/billing/gateway-ports.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { BatchService } from '../../src/domains/gateway/batch/batch.service.ts';
import { RateLimitService } from '../../src/domains/gateway/limits/rate-limit.service.ts';
import { RequestLogService } from '../../src/domains/gateway/request-log.service.ts';
import { ApiKeyService } from '../../src/domains/identity/api-keys/api-key.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';

const LARGE = DEMO_MODELS[0]!;
let app: NestFastifyApplication;
let db: PrismaService['client'];
let offsetMs = 0;

beforeAll(async () => {
  const env = { ...loadEnv(), LOG_LEVEL: 'silent' as const };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(CLOCK)
    .useValue({ now: () => new Date(Date.now() + offsetMs) })
    .compile();
  db = moduleRef.get(PrismaService).client;
  const { adapter, logger } = createHttpStack(env);
  app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await adapter.getInstance().ready();
  await db.gatewayRateLimitRule.deleteMany();
  app.get(RateLimitService).invalidate();
  const redis = app.get<Redis>(REDIS);
  for (const model of DEMO_MODELS)
    await redis.del(`gw:rt:${model.routeId}`, `gw:cc:${model.routeId}`);
  for (const model of DEMO_MODELS) {
    await app
      .get(PricingService)
      .publishPublicPrice(null, { modelId: model.id, prices: model.suggestedPrices });
  }
});
afterAll(() => app.close());

interface Tenant {
  workspaceId: string;
  admin: SessionPrincipal;
  key: { id: string; secret: string };
}

async function tenant(usdCents: number): Promise<Tenant> {
  const identity = app.get(IdentityProvisioningService);
  const user = await identity.ensureUser({
    email: `${randomUUID()}@example.test`,
    name: 'Tester',
    password: randomUUID(),
  });
  const workspace = await identity.ensureWorkspace({ name: 'Gateway test' });
  await identity.ensureMembership({ workspaceId: workspace.id, userId: user.id, role: 'ADMIN' });
  const admin: SessionPrincipal = {
    kind: 'session',
    userId: user.id,
    sessionId: 'test',
    workspaceId: workspace.id,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
  };
  if (usdCents > 0) {
    const payments = app.get(PaymentsService);
    const payment = await payments.create(admin, {
      purpose: 'TOPUP',
      amountToman: String(usdCents * 3_000),
    });
    await payments.submit(admin, payment.id, `ref-${randomUUID()}`);
    await payments.approve({ ...admin, isPlatformOperator: true }, payment.id);
  }
  const created = await app.get(ApiKeyService).create(workspace.id, admin, { name: 'k' });
  return {
    workspaceId: workspace.id,
    admin,
    key: { id: created.apiKey.id, secret: created.secret },
  };
}

const send = (t: Tenant, url: string, payload: object, headers?: Record<string, string>) =>
  app.inject({
    method: 'POST',
    url,
    headers: headers ?? { authorization: `Bearer ${t.key.secret}` },
    payload,
  });
const chat = (t: Tenant, content = 'Hello', extra: object = {}) =>
  send(t, '/v1/chat/completions', {
    model: LARGE.id,
    max_tokens: 200,
    messages: [{ role: 'user', content }],
    ...extra,
  });
const recordsOf = (t: Tenant) =>
  db.usageRecord.findMany({ where: { workspaceId: t.workspaceId }, orderBy: { createdAt: 'asc' } });
const expectBalanced = async () =>
  expect(await app.get(ReconciliationService).findDifferences()).toEqual([]);

describe('gateway with real billing and identity', () => {
  it('charges a completed request once, and every record of it agrees', async () => {
    const t = await tenant(100);
    const res = await chat(t);
    expect(res.statusCode).toBe(200);
    const { usage } = res.json<{ usage: { prompt_tokens: number; completion_tokens: number } }>();
    const [record, ...others] = await recordsOf(t);
    expect(others).toEqual([]);
    expect(record).toMatchObject({
      requestId: res.headers['x-request-id'],
      apiKeyId: t.key.id,
      outcome: 'COMPLETED',
      usageSource: 'PROVIDER',
      inputTokens: BigInt(usage.prompt_tokens),
      outputTokens: BigInt(usage.completion_tokens),
      reconciliation: 'NONE',
    });
    const request = await db.gatewayRequest.findUniqueOrThrow({
      where: { id: String(res.headers['x-request-id']) },
      include: { attempts: true },
    });
    expect(request).toMatchObject({ settlement: 'SETTLED', inputTokens: usage.prompt_tokens });
    const normalized = request.attempts[0]?.usage as unknown as Parameters<
      typeof customerCharge
    >[0];
    expect(record?.charged).toBe(customerCharge(normalized, LARGE.suggestedPrices));
    expect(record?.supplierCost).toBe(supplierCost(normalized, LARGE.landedUnitCosts));
    // Demo costs have no separate procurement fee, so both sides of the cost agree.
    expect(record?.supplierCost).toBe(request.attempts[0]?.supplierCost);
    await expectBalanced();
  });

  it('shows each workspace its own price in the model list', async () => {
    const [special, other] = [await tenant(0), await tenant(0)];
    const prices = { ...LARGE.suggestedPrices, input: 1_900_000_000n };
    await app
      .get(PricingService)
      .publish(
        { ...special.admin, isPlatformOperator: true },
        { scope: 'WORKSPACE', workspaceId: special.workspaceId },
        { modelId: LARGE.id, prices },
      );
    const input = async (t: Tenant) => {
      const res = await app.inject({
        url: `/v1/models/${LARGE.id}`,
        headers: { authorization: `Bearer ${t.key.secret}` },
      });
      return res.json<{ muxai: { prices: { per_million_tokens: { input: string } } } }>().muxai
        .prices.per_million_tokens.input;
    };
    expect(await input(special)).toBe('1.900000000');
    expect(await input(other)).toBe('2.000000000');
  });

  it('settles streams, Anthropic messages and embeddings', async () => {
    const t = await tenant(100);
    expect(sseFrames((await chat(t, 'x', { stream: true })).payload).at(-1)).toBe('[DONE]');
    const body = { model: LARGE.id, max_tokens: 50, messages: [{ role: 'user', content: 'x' }] };
    expect((await send(t, '/v1/messages', body, { 'x-api-key': t.key.secret })).statusCode).toBe(
      200,
    );
    expect(
      (await send(t, '/v1/embeddings', { model: 'muxai-demo-embed', input: 'x' })).statusCode,
    ).toBe(200);
    expect((await recordsOf(t)).map((r) => [r.modelId, r.outcome])).toEqual([
      [LARGE.id, 'COMPLETED'],
      [LARGE.id, 'COMPLETED'],
      ['muxai-demo-embed', 'COMPLETED'],
    ]);
    await expectBalanced();
  });

  it('charges nothing for failures and the delivered part of a broken stream', async () => {
    const t = await tenant(100);
    expect((await chat(t, '[[demo:connection_error]]')).statusCode).toBe(502);
    expect((await chat(t, '[[demo:error]]')).statusCode).toBe(502);
    expect((await recordsOf(t)).every((r) => r.charged === 0n)).toBe(true);
    await chat(t, '[[demo:partial_error]]', { stream: true });
    const last = (await recordsOf(t)).at(-1);
    expect(last).toMatchObject({ outcome: 'PARTIAL', usageSource: 'ESTIMATED' });
    expect(last?.charged).toBeGreaterThan(0n);
    const held = await db.gatewayRequest.count({
      where: { workspaceId: t.workspaceId, settlement: 'HELD' },
    });
    expect(held).toBe(0);
    await expectBalanced();
  });

  it('refuses without credit before calling a supplier', async () => {
    const t = await tenant(0);
    const res = await chat(t);
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ error: { type: 'insufficient_quota' } });
    expect(await recordsOf(t)).toEqual([]);
    expect(
      await db.gatewayAttempt.count({ where: { request: { workspaceId: t.workspaceId } } }),
    ).toBe(0);
  });

  it('never overdraws the wallet under parallel requests', async () => {
    const t = await tenant(1); // one cent; each request reserves up to 0.16 cents of output
    const codes = await Promise.all(
      Array.from({ length: 12 }, () => chat(t).then((r) => r.statusCode)),
    );
    expect(codes.filter((code) => code === 200).length).toBeGreaterThan(0);
    expect(codes.every((code) => code === 200 || code === 402)).toBe(true);
    const spent = (await recordsOf(t)).reduce((sum, r) => sum + r.charged, 0n);
    expect(spent).toBeLessThanOrEqual(10_000_000n);
    await expectBalanced();
  });

  it('stops a revoked key at once', async () => {
    const t = await tenant(100);
    expect((await chat(t)).statusCode).toBe(200);
    await app.get(ApiKeyService).revoke(t.workspaceId, t.admin, t.key.id);
    const res = await chat(t);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_api_key' } });
    expect(await recordsOf(t)).toHaveLength(1);
  });

  it('counts limits for several real keys and frees them with the clock', async () => {
    const t = await tenant(100);
    await db.gatewayRateLimitRule.create({
      data: { workspaceId: t.workspaceId, scope: 'WORKSPACE', window: '7d', maxRequests: 3n },
    });
    app.get(RateLimitService).invalidate();
    const second = await app.get(ApiKeyService).create(t.workspaceId, t.admin, { name: 'k2' });
    const other: Tenant = { ...t, key: { id: second.apiKey.id, secret: second.secret } };
    const codes = await Promise.all(
      [chat(t), chat(other), chat(t), chat(other), chat(t)].map(async (r) => (await r).statusCode),
    );
    expect(codes.sort()).toEqual([200, 200, 200, 429, 429]);
    offsetMs = 7.3 * 86_400_000;
    try {
      expect((await chat(other)).statusCode).toBe(200);
    } finally {
      offsetMs = 0;
    }
    await expectBalanced();
  });

  it('settles a stream the client abandoned', async () => {
    const t = await tenant(100);
    await app.listen({ port: 4115, host: '127.0.0.1' });
    const controller = new AbortController();
    const res = await fetch('http://127.0.0.1:4115/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: { authorization: `Bearer ${t.key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: LARGE.id,
        stream: true,
        messages: [{ role: 'user', content: '[[demo:tokens=2000]] [[demo:chunk_delay=20]]' }],
      }),
    });
    const reader = res.body?.getReader();
    await reader?.read();
    controller.abort();
    await waitFor(async () => (await recordsOf(t)).length === 1);
    expect((await recordsOf(t))[0]).toMatchObject({ outcome: 'PARTIAL', usageSource: 'ESTIMATED' });
    await expectBalanced();
  });

  it('reports the charge of a stopped answer as its last event', async () => {
    const t = await tenant(100);
    const client = app.get<GatewayClient>(GATEWAY_CLIENT);
    const controller = new AbortController();
    const requestId = `stop_${randomUUID()}`;
    const events: CanonicalStreamEvent[] = [];
    const call = {
      model: LARGE.id,
      stream: true,
      messages: [
        { role: 'user' as const, content: '[[demo:tokens=2000]] [[demo:chunk_delay=20]]' },
      ],
    };
    const options = { funding: 'wallet' as const, requestId, signal: controller.signal };
    for await (const event of client.chat(call, t.admin, options)) {
      events.push(event);
      if (events.length === 4) controller.abort();
    }
    const [record] = await recordsOf(t);
    expect(record).toMatchObject({ outcome: 'PARTIAL', requestId });
    expect(record?.charged).toBeGreaterThan(0n);
    expect(events.at(-1)).toMatchObject({ type: 'usage', charged: record?.charged });
    expect(events.some((event) => event.type === 'finish')).toBe(false);
    await expect(
      client.chat(call, t.admin, options)[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'duplicate_request_id' },
    });
    await expectBalanced();
  });

  it('gives up only requests that were never dispatched, and those stay down', async () => {
    const t = await tenant(100);
    const log = app.get(RequestLogService);
    const done = String((await chat(t)).headers['x-request-id']);
    const crashed = `crash_${randomUUID()}`;
    await log.open({
      requestId: crashed,
      principal: t.admin,
      modelId: LARGE.id,
      dialect: 'internal',
      surface: 'studio_chat',
      funding: 'wallet',
      stream: true,
    });
    const claim = () => log.claimUndispatched([crashed, done, 'unknown']);
    expect([...(await claim())]).toEqual([crashed]);
    expect([...(await claim())]).toEqual([crashed]); // repeatable: billing may crash in between
    await expect(log.dispatching(crashed, 'res')).rejects.toThrow('given up');
  });

  it('charges media by image, audio second and video second, and nothing for a failure', async () => {
    const t = await tenant(1_000);
    const client = app.get<GatewayClient>(GATEWAY_CLIENT);
    const options = () => ({ funding: 'wallet' as const, requestId: `media_${randomUUID()}` });
    const media = (request: CanonicalMediaRequest) => client.media(request, t.admin, options());

    const image: CanonicalMediaRequest = {
      type: 'image',
      model: 'muxai-demo-image',
      prompt: 'a cat',
      count: 2,
      size: '512x512',
    };
    const estimate = await client.estimateMedia(image, t.admin, 'wallet');
    const images = await media(image);
    expect(images).toMatchObject({ demo: true, charged: 40_000_000n });
    expect(images.charged).toBe(estimate);
    expect(images.files).toHaveLength(2);

    const speech = await media({
      type: 'speech',
      model: 'muxai-demo-speech',
      text: 'x'.repeat(45),
    });
    expect(speech).toMatchObject({ charged: 600_000n, usage: { audioSeconds: 3 } });
    const transcript = await media({
      type: 'transcription',
      model: 'muxai-demo-transcribe',
      audio: { data: new Uint8Array([1]), mediaType: 'audio/wav' },
      durationSeconds: 1.5,
    });
    expect(transcript).toMatchObject({ demo: true, charged: 150_000n, files: [] });
    const progress: number[] = [];
    const video = await client.media(
      { type: 'video', model: 'muxai-demo-video', prompt: 'waves', durationSeconds: 2 },
      t.admin,
      { ...options(), onProgress: (percent) => progress.push(percent) },
    );
    expect(video).toMatchObject({ charged: 200_000_000n });
    expect(progress).toEqual([0, 25, 50, 75, 100]);

    await expect(media({ ...image, prompt: '[[demo:error]]' })).rejects.toMatchObject({
      code: 'upstream_error',
    });
    await expect(media({ ...image, count: 5 })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(media({ ...image, model: 'muxai-demo-speech' })).rejects.toMatchObject({
      code: 'capability_unsupported',
    });
    // A cancelled call gives the hold back when its cost is known, and keeps it when it is not.
    for (const [prompt, status] of [
      ['[[demo:latency=5000]]', 'RELEASED'],
      ['[[demo:stall]]', 'RECONCILE'],
    ] as const) {
      const abort = new AbortController();
      const call = { ...options(), signal: abort.signal };
      const cancelled = client.media({ ...image, prompt }, t.admin, call);
      setTimeout(() => abort.abort(), 100);
      await expect(cancelled).rejects.toMatchObject({ code: 'upstream_error' });
      expect(
        await db.reservation.findUnique({ where: { requestId: call.requestId } }),
      ).toMatchObject({ status });
    }

    const records = await recordsOf(t);
    const total = records.reduce((sum, record) => sum + record.charged, 0n);
    expect(total).toBe(40_000_000n + 600_000n + 150_000n + 200_000_000n);
    const row = await db.gatewayRequest.findFirstOrThrow({
      where: { workspaceId: t.workspaceId, modelId: 'muxai-demo-image', status: 'COMPLETED' },
    });
    expect(row.images).toBe(2);
    await expectBalanced();
  });

  it('settles a timed-out attempt with unknown cost into reconciliation, not into a charge', async () => {
    const t = await tenant(100);
    const upstream = await startMockUpstream(4116);
    const suffix = randomUUID();
    const provider = await db.gatewayProvider.create({
      data: {
        kind: 'openai_compatible',
        name: suffix,
        baseUrl: upstream.baseUrl,
        enabled: true,
        options: { requiresApiKey: false },
      },
    });
    const model = await db.aiModel.create({
      data: {
        id: `m-${suffix}`,
        displayName: 'M',
        capabilities: { streaming: true },
        enabled: true,
      },
    });
    const route = await db.providerRoute.create({
      data: {
        modelId: model.id,
        providerId: provider.id,
        upstreamModel: 'x',
        firstContentTimeoutMs: 100,
      },
    });
    await db.routeCostVersion.create({
      data: {
        routeId: route.id,
        ...LARGE.landedUnitCosts,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      },
    });
    await app
      .get(PricingService)
      .publishPublicPrice(null, { modelId: model.id, prices: LARGE.suggestedPrices });
    upstream.enqueue({ steps: [{ hang: true }] });
    upstream.enqueue({ steps: [chunk({ content: 'never' })] });
    try {
      expect((await chat(t, 'x', { model: model.id })).statusCode).toBe(504);
      expect(upstream.requests).toHaveLength(1);
      expect((await recordsOf(t)).every((r) => r.charged === 0n)).toBe(true);
      await expectBalanced();
    } finally {
      await upstream.close();
    }
  });
});

describe('Idempotency-Key with real billing', () => {
  const keyed = (t: Tenant, key: string, content: string, extra: object = {}) =>
    send(
      t,
      '/v1/chat/completions',
      { model: LARGE.id, max_tokens: 200, messages: [{ role: 'user', content }], ...extra },
      { authorization: `Bearer ${t.key.secret}`, 'idempotency-key': key },
    );
  const reservationsOf = (t: Tenant) =>
    db.reservation.findMany({ where: { workspaceId: t.workspaceId } });

  it('charges 20 duplicates at the same time, and every later one, exactly once', async () => {
    const t = await tenant(100);
    const key = randomUUID();
    const all = await Promise.all(
      Array.from({ length: 20 }, () => keyed(t, key, 'Hi [[demo:latency=300]]')),
    );
    expect(all.map(({ statusCode }) => statusCode).sort()).toEqual([
      200,
      ...Array.from({ length: 19 }, () => 409),
    ]);
    const again = await keyed(t, key, 'Hi [[demo:latency=300]]');
    const [record, ...others] = await recordsOf(t);
    expect(others).toEqual([]);
    expect(record?.charged).toBeGreaterThan(0n);
    expect(await reservationsOf(t)).toMatchObject([{ status: 'SETTLED' }]);
    expect(again.statusCode).toBe(409);
    expect(again.headers).toMatchObject({
      'x-request-id': record?.requestId,
      'x-muxai-original-status': 'completed',
      'x-muxai-original-charge-nano-usd': String(record?.charged),
    });
    await expectBalanced();
  });

  it('keeps workspaces apart: the same key is another key in each', async () => {
    const [a, b] = [await tenant(100), await tenant(100)];
    const key = randomUUID();
    const [first, second] = [await keyed(a, key, 'Hello'), await keyed(b, key, 'Hello')];
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    const [replay] = [await keyed(b, key, 'Hello')];
    expect(replay.headers['x-request-id']).toBe(second.headers['x-request-id']);
    expect([await recordsOf(a), await recordsOf(b)].map((rows) => rows.length)).toEqual([1, 1]);
  });

  it('runs again after a failure that cost nothing, not after one that is unresolved', async () => {
    const t = await tenant(100);
    const key = randomUUID();
    for (let i = 1; i <= 2; i += 1) {
      const res = await keyed(t, key, 'Hi [[demo:error]]');
      expect(res.statusCode).toBe(502);
      expect(await recordsOf(t)).toHaveLength(i);
      await app.get<Redis>(REDIS).del(`gw:rt:${LARGE.routeId}`, `gw:cc:${LARGE.routeId}`);
    }
    expect((await recordsOf(t)).every(({ charged }) => charged === 0n)).toBe(true);

    // The provider went silent: billing keeps the hold until someone decides, so it may still cost.
    const { firstContentTimeoutMs } = await db.providerRoute.findUniqueOrThrow({
      where: { id: LARGE.routeId },
    });
    const timeout = (ms: number) =>
      db.providerRoute.update({
        where: { id: LARGE.routeId },
        data: { firstContentTimeoutMs: ms },
      });
    await timeout(200);
    try {
      const silent = randomUUID();
      const res = await keyed(t, silent, 'Hi [[demo:timeout]]');
      expect(res.statusCode).toBe(504);
      const parked = (await reservationsOf(t)).filter(({ status }) => status === 'RECONCILE');
      expect(parked).toHaveLength(1);
      const again = await keyed(t, silent, 'Hi [[demo:timeout]]');
      expect(again.statusCode).toBe(409);
      expect(again.headers).toMatchObject({
        'x-request-id': res.headers['x-request-id'],
        'x-muxai-original-status': 'failed',
      });
      expect(again.headers).not.toHaveProperty('x-muxai-original-charge-nano-usd');
      expect(await reservationsOf(t)).toHaveLength(3);
    } finally {
      await timeout(firstContentTimeoutMs);
      await app.get<Redis>(REDIS).del(`gw:rt:${LARGE.routeId}`, `gw:cc:${LARGE.routeId}`);
    }
    await expectBalanced();
  });
});

describe('the charge of a duplicate is the one billing knows', () => {
  const keyed = (t: Tenant, key: string, content = 'Hello') =>
    send(
      t,
      '/v1/chat/completions',
      { model: LARGE.id, max_tokens: 200, messages: [{ role: 'user', content }] },
      { authorization: `Bearer ${t.key.secret}`, 'idempotency-key': key },
    );
  const CHARGE = 'x-muxai-original-charge-nano-usd';
  const codeOf = (res: Awaited<ReturnType<typeof keyed>>) =>
    res.json<{ error: { code: string } }>().error.code;

  it('for each state of the hold', async () => {
    const t = await tenant(100);
    const key = randomUUID();
    const first = await keyed(t, key);
    const requestId = String(first.headers['x-request-id']);
    const [record] = await recordsOf(t);
    const find = vi.spyOn(app.get(RequestChargeService), 'find');
    const during = async (charge: Omit<RequestCharge, 'requestId'> | null) => {
      find.mockResolvedValueOnce(charge && { requestId, ...charge });
      return keyed(t, key);
    };
    try {
      const open = await during({ state: 'OPEN', charged: null });
      expect([open.statusCode, codeOf(open)]).toEqual([409, 'idempotency_request_in_progress']);
      expect(open.headers).toMatchObject({
        'retry-after': '1',
        'x-muxai-original-request-id': requestId,
      });
      expect(open.headers).not.toHaveProperty(CHARGE);
      expect(find).toHaveBeenLastCalledWith(t.workspaceId, requestId);

      const undecided = await during({ state: 'UNDER_RECONCILIATION', charged: null });
      expect(codeOf(undecided)).toBe('idempotency_request_completed');
      expect(undecided.headers).not.toHaveProperty(CHARGE);
      expect(undecided.payload).toContain('not final yet');

      const settled = await during({ state: 'SETTLED', charged: 123n });
      expect(settled.headers[CHARGE]).toBe('123');
      expect((await during({ state: 'RELEASED', charged: 0n })).headers[CHARGE]).toBe('0');
      // Billing does not know the request: the copy of the gateway counts.
      expect((await during(null)).headers[CHARGE]).toBe(String(record?.charged));
    } finally {
      find.mockRestore();
    }
    expect((await keyed(t, key)).headers[CHARGE]).toBe(String(record?.charged));
    expect(await recordsOf(t)).toHaveLength(1);
  });

  it('after an operator has decided about a parked hold', async () => {
    const t = await tenant(100);
    const where = { id: LARGE.routeId };
    const { firstContentTimeoutMs } = await db.providerRoute.findUniqueOrThrow({ where });
    const operator = { ...t.admin, isPlatformOperator: true };
    const usage = { ...emptyUsage('provider'), inputTokens: 100, outputTokens: 50, requests: 1 };
    try {
      for (const action of ['settle', 'release'] as const) {
        await db.providerRoute.update({ where, data: { firstContentTimeoutMs: 200 } });
        const key = randomUUID();
        const silent = 'Hi [[demo:timeout]]';
        const res = await keyed(t, key, silent);
        expect(res.statusCode).toBe(504);
        const requestId = String(res.headers['x-request-id']);
        const parked = await keyed(t, key, silent);
        expect(parked.statusCode).toBe(409);
        expect(parked.headers).not.toHaveProperty(CHARGE);

        const hold = await db.reservation.findFirstOrThrow({
          where: { workspaceId: t.workspaceId, status: 'RECONCILE' },
        });
        await app
          .get(ReservationsService)
          .resolveHold(
            operator,
            hold.id,
            action === 'settle'
              ? { action, usage, supplierCost: null, reason: 'the provider reported this usage' }
              : { action, supplierCost: null, reason: 'the provider did nothing' },
          );
        const { charged } = await db.reservation.findUniqueOrThrow({ where: { id: hold.id } });
        if (action === 'settle') expect(charged).toBeGreaterThan(0n);
        const decided = await keyed(t, key, silent);
        expect(decided.statusCode).toBe(409);
        expect(decided.headers).toMatchObject({
          'x-muxai-original-request-id': requestId,
          [CHARGE]: String(action === 'settle' ? charged : 0n),
        });
        await app.get<Redis>(REDIS).del(`gw:rt:${LARGE.routeId}`, `gw:cc:${LARGE.routeId}`);
      }
    } finally {
      await db.providerRoute.update({ where, data: { firstContentTimeoutMs } });
      await app.get<Redis>(REDIS).del(`gw:rt:${LARGE.routeId}`, `gw:cc:${LARGE.routeId}`);
    }
    await expectBalanced();
  });
});

describe('other entry points with real billing', () => {
  it('charges a batch item and a Gemini request like a normal one, and stops a revoked key', async () => {
    const t = await tenant(500);
    const batches = app.get(BatchService);
    const requests = [
      {
        custom_id: 'a',
        body: { model: LARGE.id, max_tokens: 50, messages: [{ role: 'user', content: 'Hello' }] },
      },
    ];
    const payload = { endpoint: '/v1/chat/completions', requests };
    const first = await send(t, '/v1/batches', payload);
    expect(first.statusCode).toBe(200);
    await batches.runWaiting();
    const gemini = await send(
      t,
      `/v1beta/models/${LARGE.id}:generateContent`,
      { contents: [{ parts: [{ text: 'Hello' }] }] },
      { 'x-goog-api-key': t.key.secret },
    );
    expect(gemini.statusCode).toBe(200);
    const records = await recordsOf(t);
    expect(records.map(({ surface }) => surface)).toEqual(['batch', 'api']);
    for (const record of records) expect(record.charged).toBeGreaterThan(0n);

    const second = await send(t, '/v1/batches', payload);
    await app.get(ApiKeyService).revoke(t.workspaceId, t.admin, t.key.id);
    await waitFor(async () => {
      const batch = await db.gatewayBatch.findUnique({
        where: { id: second.json<{ id: string }>().id },
      });
      return batch?.status === 'CANCELLED';
    });
    await batches.runWaiting();
    expect(await recordsOf(t)).toHaveLength(2);
  });
});

describe('minimum price at publication', () => {
  it('refuses a price below the landed cost of any active route', async () => {
    const port = app.get<RouteCostPort>(ROUTE_COST_PORT);
    const suffix = randomUUID();
    const modelId = `floor-${suffix}`;
    const provider = await db.gatewayProvider.create({
      data: {
        kind: 'openai_compatible',
        name: `floor ${suffix}`,
        baseUrl: 'http://localhost:1/v1',
        enabled: true,
      },
    });
    const route = (upstreamModel: string, enabled: boolean) => ({
      providerId: provider.id,
      upstreamModel,
      enabled,
    });
    const { routes } = await db.aiModel.create({
      data: {
        id: modelId,
        displayName: modelId,
        capabilities: {},
        routes: { create: [route('costed', true), route('unknown', true), route('off', false)] },
      },
      include: { routes: true },
    });
    const idOf = (name: string) => routes.find((row) => row.upstreamModel === name)!.id;
    const cost = (routeId: string, landed: bigint, effectiveFrom: Date) => ({
      routeId,
      input: landed,
      cachedInput: landed,
      cacheWrite: landed,
      output: landed,
      effectiveFrom,
    });
    await db.routeCostVersion.createMany({
      data: [
        cost(idOf('costed'), 500_000_000n, new Date('2026-01-01T00:00:00Z')),
        cost(idOf('costed'), 1_000_000_000n, new Date('2026-02-01T00:00:00Z')),
        cost(idOf('costed'), 9_000_000_000n, new Date('2100-01-01T00:00:00Z')),
        cost(idOf('off'), 9_000_000_000n, new Date('2026-01-01T00:00:00Z')),
      ],
    });
    const costs = await port.activeRouteCosts([modelId, 'no-such-model']);
    expect(costs.every(({ providerId }) => providerId === provider.id)).toBe(true);
    expect(new Map(costs.map((row) => [row.routeId, row.landedUnitCosts?.input]))).toEqual(
      new Map([
        [idOf('costed'), 1_000_000_000n],
        [idOf('unknown'), undefined],
      ]),
    );

    const pricing = app.get(PricingService);
    const flat = (price: bigint) => ({
      modelId,
      prices: { input: price, cachedInput: price, cacheWrite: price, output: price },
    });
    await expect(pricing.publishPublicPrice(null, flat(999_999_999n))).rejects.toMatchObject({
      code: 'PRICE_BELOW_MINIMUM',
    });
    expect(await db.priceEntry.count({ where: { modelId } })).toBe(0);
    await pricing.publishPublicPrice(null, flat(5_000_000_000n));
    await db.gatewayProvider.update({ where: { id: provider.id }, data: { enabled: false } });
    expect(await port.activeRouteCosts([modelId])).toEqual([]);
  });
});
