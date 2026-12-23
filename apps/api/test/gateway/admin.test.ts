// Provider administration over HTTP, credential storage, supplier balance and the worker jobs.
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AdminModelDto, AdminRouteDto, ProviderDto, RouteCostDto } from '@muxai/contracts';
import {
  chunk,
  DONE,
  startMockUpstream,
  usageChunk,
} from '../../../../packages/gateway/test/mock-upstream.ts';
import type { MockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
import { CredentialVault, credentialHint } from '../../src/domains/gateway/credential-vault.ts';
import { GatewayJobsService } from '../../src/domains/gateway/jobs/gateway-jobs.service.ts';
import { startHarness, type Harness } from './harness.ts';

/** Test value of this suite only. */
const SECRET = 'test-credential-value-7Q4z';
let h: Harness;
let upstream: MockUpstream;

beforeAll(async () => {
  h = await startHarness();
  upstream = await startMockUpstream(4114);
});
afterAll(async () => {
  await h.app.close();
  await upstream.close();
});
beforeEach(() => {
  h.billing.reset();
  h.fakes.audits.length = 0;
  h.fakes.events.length = 0;
  h.fakes.auditFails = false;
});

const call = async <T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  payload?: object,
  cookie = 'session=operator',
) => {
  const res = await h.app.inject({
    method,
    url: `/api/admin${path}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
  const body = res.json<{ data: T; error?: { code: string; details?: Record<string, unknown> } }>();
  return {
    status: res.statusCode,
    data: body.data,
    code: body.error?.code,
    details: body.error?.details,
    text: res.payload,
  };
};
let sequence = 0;
const createProvider = async (extra: object = {}): Promise<ProviderDto> => {
  const res = await call<ProviderDto>('POST', '/providers', {
    kind: 'openai_compatible',
    name: `supplier ${(sequence += 1)}`,
    baseUrl: upstream.baseUrl,
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.data;
};
const PRICES = { input: '1', cachedInput: '0.1', cacheWrite: '1.25', output: '4' };

describe('credential vault', () => {
  const key = (fill: number) => Buffer.alloc(32, fill).toString('base64');
  it('round-trips, binds to the provider, detects changes and supports rotation', () => {
    const vault = new CredentialVault([key(1)]);
    const blob = vault.seal('p1', { apiKey: SECRET });
    expect(vault.open('p1', blob)).toEqual({ apiKey: SECRET });
    expect(Buffer.from(blob).includes(SECRET)).toBe(false);
    expect(Buffer.from(vault.seal('p1', { apiKey: SECRET })).equals(Buffer.from(blob))).toBe(false);
    expect(() => vault.open('p2', blob)).toThrow('could not be decrypted');
    const changed = new Uint8Array(blob);
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    expect(() => vault.open('p1', changed)).toThrow('could not be decrypted');
    expect(new CredentialVault([key(2), key(1)]).open('p1', blob)).toEqual({ apiKey: SECRET });
    expect(() => new CredentialVault([key(2)]).open('p1', blob)).toThrow('not configured');
    expect(() => new CredentialVault(['c2hvcnQ='])).toThrow('32 bytes');
    expect(credentialHint('short')).toBeNull();
  });
});

describe('providers', () => {
  it('is for the operator only', async () => {
    expect((await call('GET', '/providers', undefined, 'session=admin')).status).toBe(403);
    expect((await call('GET', '/providers', undefined, 'none')).status).toBe(401);
  });

  it('stores credentials encrypted and never returns, audits or stores them in clear', async () => {
    const provider = await createProvider();
    expect(provider).toMatchObject({
      enabled: false,
      status: 'not_configured',
      credentials: { configured: false },
    });
    expect((await call('PATCH', `/providers/${provider.id}`, { enabled: true })).code).toBe(
      'PROVIDER_NOT_CONFIGURED',
    );

    const set = await call<ProviderDto>('PUT', `/providers/${provider.id}/credentials`, {
      credentials: { apiKey: SECRET },
    });
    expect(set.data).toMatchObject({
      status: 'disabled',
      credentials: { configured: true, hints: { apiKey: SECRET.slice(-4) } },
    });
    expect(
      (await call<ProviderDto>('PATCH', `/providers/${provider.id}`, { enabled: true })).data
        .status,
    ).toBe('ready');
    const everything = [
      set.text,
      (await call('GET', '/providers')).text,
      (await call('GET', '/gateway/health')).text,
      inspect(h.fakes.audits, { depth: null }),
      inspect(await h.prisma.gatewayProvider.findMany(), { depth: null }),
    ].join('\n');
    expect(everything).not.toContain(SECRET);
    expect(h.fakes.audits.map((entry) => entry.action)).toEqual([
      'provider.created',
      'provider.credentials_set',
      'provider.updated',
    ]);
    expect(
      (
        await call('PUT', `/providers/${provider.id}/credentials`, {
          credentials: { password: 'x' },
        })
      ).code,
    ).toBe('UNKNOWN_CREDENTIAL_FIELD');
  });

  it('drops credentials when the address moves to another origin, not for another path', async () => {
    const { id } = await createProvider();
    await call('PUT', `/providers/${id}/credentials`, { credentials: { apiKey: SECRET } });
    await call('PATCH', `/providers/${id}`, { enabled: true });
    const samePlace = await call<ProviderDto>('PATCH', `/providers/${id}`, {
      baseUrl: `${upstream.baseUrl}/x`,
    });
    expect(samePlace.data).toMatchObject({ enabled: true, credentials: { configured: true } });
    const moved = await call<ProviderDto>('PATCH', `/providers/${id}`, {
      baseUrl: 'http://127.0.0.1:4118/v1',
      enabled: true,
    });
    expect(moved.data).toMatchObject({
      enabled: false,
      credentials: { configured: false, hints: {} },
    });
  });

  it('refuses forbidden destinations, unavailable kinds, duplicate names and demo changes', async () => {
    for (const baseUrl of [
      'http://example.test/v1',
      'ftp://127.0.0.1',
      'https://user:pw@example.test',
      'nonsense',
    ]) {
      const res = await call('POST', '/providers', {
        kind: 'openai_compatible',
        name: 'x',
        baseUrl,
      });
      expect(res).toMatchObject({ status: 400, code: 'DESTINATION_NOT_ALLOWED' });
      expect(res.details?.reason).toEqual(expect.any(String));
    }
    expect(
      (await call('POST', '/providers', { kind: 'demo', name: 'x', baseUrl: upstream.baseUrl }))
        .code,
    ).toBe('PROVIDER_KIND_UNAVAILABLE');
    const { name } = await createProvider();
    expect(
      (
        await call('POST', '/providers', {
          kind: 'openai_compatible',
          name,
          baseUrl: upstream.baseUrl,
        })
      ).code,
    ).toBe('PROVIDER_NAME_TAKEN');
    expect(
      (await call('PATCH', '/providers/provider_demo', { baseUrl: upstream.baseUrl })).code,
    ).toBe('DEMO_FIXTURE');
    expect((await call('GET', '/providers/missing')).status).toBe(404);
  });

  it('stores, returns, changes and clears the renewal date', async () => {
    const { id, renewalDate } = await createProvider({ renewalDate: '2027-02-28' });
    expect(renewalDate).toBe('2027-02-28');
    const read = async () => (await call<ProviderDto>('GET', `/providers/${id}`)).data.renewalDate;
    expect(await read()).toBe('2027-02-28');
    await call('PATCH', `/providers/${id}`, { renewalDate: '2028-02-29' });
    expect(await read()).toBe('2028-02-29');
    // An unrelated change leaves it alone.
    await call('PATCH', `/providers/${id}`, { lowBalanceThreshold: '1' });
    expect(await read()).toBe('2028-02-29');
    expect((await call('PATCH', `/providers/${id}`, { renewalDate: '2027-02-30' })).status).toBe(
      400,
    );
    await call('PATCH', `/providers/${id}`, { renewalDate: null });
    expect(await read()).toBeNull();
  });

  it('stores the change and its audit entry together or not at all', async () => {
    const { id, name } = await createProvider();
    h.fakes.auditFails = true;
    expect((await call('PATCH', `/providers/${id}`, { name: 'changed' })).status).toBe(500);
    h.fakes.auditFails = false;
    expect((await call<ProviderDto>('GET', `/providers/${id}`)).data.name).toBe(name);
    expect(h.fakes.auditTransactions.length).toBeGreaterThan(0);
    expect(h.fakes.auditTransactions.every((tx) => tx !== undefined)).toBe(true);
  });
});

describe('models, routes and costs', () => {
  it('goes from a new model to a served request with the stored key', async () => {
    const provider = await createProvider({ options: { healthCheck: false } });
    await call('PUT', `/providers/${provider.id}/credentials`, { credentials: { apiKey: SECRET } });
    await call('PATCH', `/providers/${provider.id}`, { enabled: true });
    const model = {
      id: 'vendor/new-model',
      displayName: 'New model',
      capabilities: {
        streaming: true,
        tools: false,
        structuredOutput: false,
        vision: false,
        embeddings: false,
        image: false,
        audio: false,
        video: false,
      },
      contextWindow: 10_000,
      maxOutputTokens: 1_000,
    };
    expect((await call<AdminModelDto>('POST', '/models', model)).data).toMatchObject({
      enabled: false,
      routes: [],
    });
    expect((await call('POST', '/models', model)).code).toBe('MODEL_EXISTS');
    const target = { modelId: model.id, providerId: provider.id, upstreamModel: 'vendor-1' };
    const route = (await call<AdminRouteDto>('POST', '/routes', { ...target, maxConcurrency: 3 }))
      .data;
    expect(route).toMatchObject({ enabled: false, currentCost: null, maxConcurrency: 3 });
    expect((await call('POST', '/routes', target)).code).toBe('ROUTE_EXISTS');
    expect((await call('PATCH', `/routes/${route.id}`, { enabled: true })).code).toBe(
      'ROUTE_COST_MISSING',
    );

    const cost = await call<RouteCostDto>('POST', `/routes/${route.id}/costs`, {
      supplierPrices: PRICES,
      procurementFeeBps: 333,
      source: 'invoice 1',
    });
    expect(cost.data).toMatchObject({
      current: true,
      supplierPrices: { input: '1.000000000', output: '4.000000000' },
      landedCosts: { input: '1.033300000', cachedInput: '0.103330000', output: '4.133200000' },
    });
    const later = new Date(Date.now() + 86_400_000).toISOString();
    await call('POST', `/routes/${route.id}/costs`, {
      supplierPrices: { ...PRICES, input: '9' },
      effectiveFrom: later,
    });
    expect(
      (
        await call('POST', `/routes/${route.id}/costs`, {
          supplierPrices: PRICES,
          effectiveFrom: '2020-01-01T00:00:00Z',
        })
      ).status,
    ).toBe(400);
    expect(
      (await call<RouteCostDto[]>('GET', `/routes/${route.id}/costs`)).data.map((c) => c.current),
    ).toEqual([false, true]);

    expect((await call('PATCH', `/routes/${route.id}`, { enabled: true })).status).toBe(200);
    expect(
      (await call('PATCH', `/models/${encodeURIComponent(model.id)}`, { enabled: true })).status,
    ).toBe(200);
    upstream.enqueue({
      steps: [
        chunk({ content: 'ok' }),
        chunk({}, 'stop'),
        usageChunk({ prompt_tokens: 1_000, completion_tokens: 500 }),
        DONE,
      ],
    });
    expect((await h.chat({ model: model.id })).statusCode).toBe(200);
    expect(upstream.requests.at(-1)?.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(h.billing.settled[0]?.attempts[0]).toMatchObject({
      landedUnitCosts: { input: 1_033_300_000n },
    });

    const usage = await call<Record<string, unknown>[]>('GET', '/gateway/route-usage?days=1');
    expect(usage.data.find((row) => row.routeId === route.id)).toMatchObject({
      attempts: 1,
      inputTokens: 1_000,
      outputTokens: 500,
      // 1,000 x 1 USD/1M + 500 x 4 USD/1M
      supplierCost: '0.003000000',
      unmeteredAttempts: 0,
    });
  });

  it('stops using a route that is switched off', async () => {
    const provider = await createProvider({ options: { requiresApiKey: false } });
    await call('PATCH', `/providers/${provider.id}`, { enabled: true });
    const model = 'vendor/two-routes';
    await h.prisma.aiModel.create({
      data: {
        id: model,
        displayName: model,
        capabilities: { streaming: true },
        maxOutputTokens: 100,
        enabled: true,
      },
    });
    const ids: Record<string, string> = {};
    for (const [upstreamModel, input] of [
      ['cheap', '1'],
      ['dear', '9'],
    ] as const) {
      const { data } = await call<AdminRouteDto>('POST', '/routes', {
        modelId: model,
        providerId: provider.id,
        upstreamModel,
      });
      ids[upstreamModel] = data.id;
      await call('POST', `/routes/${data.id}/costs`, { supplierPrices: { ...PRICES, input } });
      expect((await call('PATCH', `/routes/${data.id}`, { enabled: true })).status).toBe(200);
    }
    const servedBy = async () => {
      const sent = upstream.requests.length;
      upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
      expect((await h.chat({ model, max_tokens: 1 })).statusCode).toBe(200);
      return upstream.requests.slice(sent).map((r) => r.body.model);
    };
    expect(await servedBy()).toEqual(['cheap']);
    const off = await call<AdminRouteDto>('PATCH', `/routes/${ids.cheap}`, { enabled: false });
    expect(off.data.enabled).toBe(false);
    expect(await servedBy()).toEqual(['dear']);
    await call('PATCH', `/routes/${ids.dear}`, { enabled: false });
    const sent = upstream.requests.length;
    expect((await h.chat({ model, max_tokens: 1 })).statusCode).toBe(503);
    expect(upstream.requests).toHaveLength(sent);
  });

  it('keeps demo and real apart', async () => {
    const provider = await createProvider();
    const route = { modelId: 'muxai-demo-large', providerId: provider.id, upstreamModel: 'x' };
    expect((await call('POST', '/routes', route)).code).toBe('DEMO_FIXTURE');
    expect(
      (
        await call('POST', '/routes', {
          ...route,
          modelId: 'vendor/new-model',
          providerId: 'provider_demo',
        })
      ).code,
    ).toBe('DEMO_FIXTURE');
    expect((await call('PATCH', '/models/muxai-demo-large', { displayName: 'GPT' })).code).toBe(
      'DEMO_FIXTURE',
    );
  });

  it('stores routing weights and rejects all zeros', async () => {
    const weights = {
      costWeight: 10,
      reliabilityWeight: 80,
      latencyWeight: 5,
      capacityWeight: 5,
      balanceTolerance: 0,
    };
    expect((await call('PUT', '/routing', weights)).data).toEqual(weights);
    expect((await call('GET', '/routing')).data).toEqual(weights);
    const zero = {
      costWeight: 0,
      reliabilityWeight: 0,
      latencyWeight: 0,
      capacityWeight: 0,
      balanceTolerance: 0,
    };
    expect((await call('PUT', '/routing', zero)).status).toBe(400);
  });
});

describe('supplier balance', () => {
  it('takes typed amounts in any length up to nine decimals and refuses the rest', async () => {
    const { id } = await createProvider({ lowBalanceThreshold: ' 2.5 ' });
    const threshold = async (lowBalanceThreshold: unknown) =>
      call<ProviderDto>('PATCH', `/providers/${id}`, { lowBalanceThreshold });
    for (const [typed, stored] of [
      ['2', '2.000000000'],
      ['2.500000000', '2.500000000'],
      ['0.000000001', '0.000000001'],
      ['10000000', '10000000.000000000'],
    ] as const) {
      expect((await threshold(typed)).data.balance.lowBalanceThreshold).toBe(stored);
    }
    for (const refused of ['-1', '1e3', '1.0000000001', '10000000.000000001', 2, '']) {
      expect((await threshold(refused)).status).toBe(400);
    }
    // Fees may be left out.
    const bought = await call<ProviderDto>('POST', `/providers/${id}/credit-purchases`, {
      amount: '2.5',
    });
    expect(bought.status).toBeLessThan(300);
    const [entry] = await h.prisma.providerCreditEntry.findMany({ where: { providerId: id } });
    expect(entry).toMatchObject({ amount: 2_500_000_000n, fees: 0n });
  });

  it('keeps confirmed and estimated apart and repeats one warning per episode', async () => {
    const { id, name } = await createProvider({ lowBalanceThreshold: '5' });
    const at = `/providers/${id}`;
    expect((await call<ProviderDto>('GET', at)).data.balance).toMatchObject({
      confirmed: null,
      estimated: null,
      low: false,
    });
    await call('POST', `${at}/confirmed-balances`, { amount: '10' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const bought = await call<ProviderDto>('POST', `${at}/credit-purchases`, {
      amount: '20',
      fees: '0.6',
      reference: 'INV-1',
    });
    expect(bought.data.balance).toMatchObject({
      confirmed: '10.000000000',
      estimated: '30.000000000',
      low: false,
    });

    const attempt = (supplierCost: bigint | null, n: number) => ({
      sequence: n,
      routeId: 'r',
      providerId: id,
      upstreamModel: 'm',
      startedAt: new Date(),
      totalMs: 1,
      result: 'success' as const,
      reachedProvider: true,
      supplierCost,
    });
    await h.prisma.gatewayRequest.create({
      data: {
        id: `req_${id}`,
        workspaceId: 'ws_1',
        principalKind: 'api_key',
        modelId: 'm',
        dialect: 'openai_chat',
        surface: 'api',
        funding: 'wallet',
        stream: false,
        status: 'COMPLETED',
        createdAt: new Date(),
        attempts: { create: [attempt(26_000_000_000n, 0), attempt(null, 1)] },
      },
    });
    const jobs = h.app.get(GatewayJobsService);
    await jobs.watchProviders();
    await jobs.watchProviders();
    const warnings = () =>
      h.fakes.events.filter((e) => e.type === 'provider.low_balance' && e.providerId === id);
    const since = async () =>
      (await h.prisma.gatewayProvider.findUniqueOrThrow({ where: { id } })).lowBalanceSince;
    const first = await since();
    const low = {
      type: 'provider.low_balance',
      providerId: id,
      providerName: name,
      occurredAt: first?.toISOString(),
    };
    // Repeated until the balance recovers, in case the first one was lost; same episode, same time.
    expect(warnings()).toEqual([low, low]);
    expect((await call<ProviderDto>('GET', at)).data.balance).toMatchObject({
      confirmed: '10.000000000',
      estimated: '4.000000000',
      unmeteredAttempts: 1,
      low: true,
    });
    await call('POST', `${at}/credit-purchases`, { amount: '50' });
    expect(await since()).toBeNull();
    expect(warnings()).toHaveLength(2);
    await call('POST', `${at}/confirmed-balances`, { amount: '1' });
    expect(warnings()).toHaveLength(3);
    const second = await since();
    expect(second?.getTime()).toBeGreaterThan(first?.getTime() ?? Infinity);
    expect(warnings().at(-1)).toEqual({ ...low, occurredAt: second?.toISOString() });

    const entries = await h.app.inject({
      url: `/api/admin/providers/${id}/credit-entries?limit=2`,
      headers: { cookie: 'session=operator' },
    });
    expect(entries.json<{ data: unknown[]; nextCursor: string }>().data).toHaveLength(2);
    await expect(
      h.prisma.$executeRaw`UPDATE provider_credit_entries SET amount = 1 WHERE provider_id = ${id}`,
    ).rejects.toThrow(/append-only/);
  });
});

describe('worker jobs', () => {
  it('registers and schedules handlers in the worker only', () => {
    const registered = (role: 'api' | 'worker'): string[] => {
      const names: string[] = [];
      const registry = {
        register: (name: string) => void names.push(`register ${name}`),
        schedule: (name: string, seconds: number) => void names.push(`schedule ${name} ${seconds}`),
        enqueue: () => Promise.resolve(),
      };
      const unused = {} as never;
      new GatewayJobsService(
        role,
        registry,
        unused,
        unused,
        unused,
        unused,
        unused,
        unused,
        unused,
      ).onModuleInit();
      return names;
    };
    expect(registered('api')).toEqual([]);
    expect(registered('worker')).toEqual([
      'register gateway.provider-health',
      'schedule gateway.provider-health 60',
      'register gateway.confirm-settlements',
      'schedule gateway.confirm-settlements 60',
      'register gateway.batches',
      'schedule gateway.batches 60',
    ]);
  });

  it('marks a provider unhealthy after two failures and back after a success', async () => {
    await h.prisma.gatewayProvider.updateMany({
      where: { kind: 'openai_compatible' },
      data: { enabled: false },
    });
    const { id, name } = await createProvider({ options: { requiresApiKey: false } });
    await call('PATCH', `/providers/${id}`, { enabled: true });
    const jobs = h.app.get(GatewayJobsService);
    const status = async () => (await call<ProviderDto>('GET', `/providers/${id}`)).data.status;
    upstream.enqueue({ status: 500, json: {} });
    await jobs.watchProviders();
    expect(await status()).toBe('ready');
    upstream.enqueue({ status: 500, json: {} });
    await jobs.watchProviders();
    expect(await status()).toBe('unhealthy');
    const checkedAt = async () =>
      (
        await h.prisma.gatewayProvider.findUniqueOrThrow({ where: { id } })
      ).healthCheckedAt?.toISOString();
    const failedAt = await checkedAt();
    upstream.enqueue({ json: { object: 'list', data: [] } });
    const check = await call<{ ok: boolean; provider: ProviderDto }>(
      'POST',
      `/providers/${id}/check`,
    );
    expect(check.data).toMatchObject({ ok: true, provider: { status: 'ready' } });
    const change = { type: 'provider.health_changed', providerId: id, providerName: name };
    expect(h.fakes.events.filter((e) => e.type === 'provider.health_changed')).toEqual([
      { ...change, healthy: false, occurredAt: failedAt },
      { ...change, healthy: true, occurredAt: await checkedAt() },
    ]);
  });

  it('confirms a settlement that failed during the request, with the same usage', async () => {
    h.billing.settleFailures = 99;
    const res = await h.chat({});
    expect(res.statusCode).toBe(200);
    const id = String(res.headers['x-request-id']);
    h.billing.settleFailures = 0;
    const jobs = h.app.get(GatewayJobsService);
    await jobs.confirmSettlements();
    expect(h.billing.settled).toHaveLength(0); // still within the grace period
    h.fakes.now = new Date(Date.now() + 120_000);
    await jobs.confirmSettlements();
    await jobs.confirmSettlements();
    h.fakes.now = null;
    const row = await h.prisma.gatewayRequest.findUniqueOrThrow({ where: { id } });
    expect(row.settlement).toBe('SETTLED');
    expect(h.billing.settled).toMatchObject([
      {
        reservationId: `res_${id}`,
        outcome: 'completed',
        usage: { inputTokens: row.inputTokens, outputTokens: row.outputTokens, source: 'provider' },
        attempts: [{ result: 'success', landedUnitCosts: { input: 1_000_000_000n } }],
      },
    ]);
  });
});
