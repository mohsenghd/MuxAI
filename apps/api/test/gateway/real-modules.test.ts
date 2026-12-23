// The gateway against the real identity and billing domains: nothing is faked except the supplier.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Redis } from 'ioredis';
import { loadEnv } from '@muxai/config';
import { CLOCK } from '@muxai/contracts';
import type { SessionPrincipal } from '@muxai/contracts';
import { customerCharge, supplierCost } from '@muxai/billing';
import { DEMO_MODELS } from '@muxai/gateway';
import { chunk, startMockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
// Points DATABASE_URL at the private test database.
import { sseFrames, waitFor } from './harness.ts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ENV, REDIS } from '../../src/common/tokens.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { RateLimitService } from '../../src/domains/gateway/limits/rate-limit.service.ts';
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
