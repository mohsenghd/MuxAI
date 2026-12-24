// Provider presets, health history, and edits reaching every process.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVIDER_KINDS } from '@muxai/contracts';
import type { ProviderDto, ProviderHealthHistoryDto, ProviderKindDto } from '@muxai/contracts';
import { PROVIDER_MATRIX } from '@muxai/gateway';
import { startMockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
import type { MockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
import { ProviderHealthService } from '../../src/domains/gateway/admin/provider-health.service.ts';
import { RoutingSettingsService } from '../../src/domains/gateway/routing-settings.service.ts';
import { API_KEY, startHarness, type Harness } from './harness.ts';

let h: Harness;
let second: Harness;
let upstream: MockUpstream;
beforeAll(async () => {
  h = await startHarness();
  second = await startHarness({ keepData: true });
  upstream = await startMockUpstream(4117);
});
afterAll(async () => {
  await h.app.close();
  await second.app.close();
  await upstream.close();
});

const call = async <T>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  path: string,
  payload?: object,
) => {
  const res = await h.app.inject({
    method,
    url: `/api/admin${path}`,
    headers: { cookie: 'session=operator' },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, data: res.json<{ data: T }>().data };
};

describe('provider kinds', () => {
  it('labels every live adapter as unverified and names its sources', async () => {
    const { data } = await call<ProviderKindDto[]>('GET', '/provider-kinds');
    const of = (kind: string) => data.find((entry) => entry.kind === kind);
    // Phase 2 added a second local fixture kind; every other kind is a live adapter, as before.
    // Contracted supply is set up under Supply and is not offered here (Phase 3, D-P3-1).
    expect(of('contracted_supplier')).toBeUndefined();
    const live = PROVIDER_KINDS.filter(
      (kind) =>
        kind !== 'demo' && kind !== 'synthetic_subscription' && kind !== 'contracted_supplier',
    );
    for (const kind of live) {
      expect(of(kind)).toMatchObject({ availability: 'available', verification: 'unverified' });
      expect(of(kind)?.sources.length).toBeGreaterThan(0);
    }
    expect(of('demo')).toMatchObject({
      availability: 'demo_only',
      verification: 'not_applicable',
    });
    expect(of('synthetic_subscription')).toMatchObject({
      availability: 'demo_only',
      verification: 'not_applicable',
      defaultBaseUrl: null,
      credentialFields: [],
    });
    expect(live).toHaveLength(14);
    const required = (kind: string) =>
      of(kind)
        ?.credentialFields.filter((field) => field.required)
        .map((field) => field.name);
    expect(required('azure_openai')).toEqual(['apiKey']);
    expect(required('bedrock')).toEqual(['accessKeyId', 'secretAccessKey']);
    expect(required('vertex')).toEqual(['serviceAccountJson']);
    expect(of('demo')?.defaultBaseUrl).toBeNull();
    expect(of('anthropic')?.defaultBaseUrl).toBe(PROVIDER_MATRIX.anthropic.baseUrl);
  });

  const secret = 'test-value-of-this-suite';
  const apiKey = { apiKey: secret };
  it.each([
    [
      'anthropic',
      { type: 'error', error: { type: 'overloaded_error', message: 'x' } },
      apiKey,
      'x-api-key',
      secret,
    ],
    [
      'gemini',
      { error: { code: 503, status: 'UNAVAILABLE', message: 'x' } },
      apiKey,
      'x-goog-api-key',
      secret,
    ],
    ['openai', { error: { message: 'x' } }, apiKey, 'authorization', `Bearer ${secret}`],
    ['azure_openai', { error: { message: 'x' } }, apiKey, 'api-key', secret],
    [
      'bedrock',
      { message: 'x' },
      { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: secret },
      'authorization',
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/bedrock\/aws4_request, /,
    ],
  ])(
    'sends a customer request through a %s provider',
    async (kind, errorBody, credentials, header, value) => {
      const provider = (
        await call<ProviderDto>('POST', '/providers', {
          kind,
          name: `preset ${kind}`,
          baseUrl: upstream.baseUrl,
          options: { healthCheck: false, ...(kind === 'bedrock' ? { region: 'eu-west-1' } : {}) },
        })
      ).data;
      expect((await call('PATCH', `/providers/${provider.id}`, { enabled: true })).status).toBe(
        409,
      );
      await call('PUT', `/providers/${provider.id}/credentials`, {
        credentials,
      });
      expect((await call('PATCH', `/providers/${provider.id}`, { enabled: true })).status).toBe(
        200,
      );
      const id = `preset-${kind}`;
      await h.prisma.aiModel.create({
        data: {
          id,
          displayName: id,
          capabilities: { streaming: true },
          contextWindow: 1_000,
          maxOutputTokens: 100,
          enabled: true,
          routes: { create: { id: `r-${kind}`, providerId: provider.id, upstreamModel: 'u' } },
        },
      });
      await h.prisma.routeCostVersion.create({
        data: {
          routeId: `r-${kind}`,
          input: 1n,
          cachedInput: 1n,
          cacheWrite: 1n,
          output: 1n,
          effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        },
      });
      const sentBefore = upstream.requests.length;
      for (let i = 0; i < 5; i += 1) upstream.enqueue({ status: 503, json: errorBody });
      const res = await h.chat({ model: id });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      const sent = upstream.requests[sentBefore];
      expect(sent?.headers[header]).toEqual(
        typeof value === 'string' ? value : expect.stringMatching(value),
      );
      // The matrix option of the kind is applied.
      if (kind.endsWith('openai')) expect(sent?.body).toHaveProperty('max_completion_tokens');
      await h.prisma.gatewayProvider.update({
        where: { id: provider.id },
        data: { enabled: false },
      });
    },
  );
});

describe('health history', () => {
  it('records checks, summarizes them and forgets old ones', async () => {
    const demo = await h.prisma.gatewayProvider.findFirstOrThrow({ where: { kind: 'demo' } });
    const at = (hoursAgo: number, ok: boolean) => ({
      providerId: demo.id,
      checkedAt: new Date(Date.now() - hoursAgo * 3_600_000),
      ok,
      latencyMs: 10,
      detail: ok ? null : 'HTTP 503',
    });
    await h.prisma.providerHealthCheck.deleteMany();
    await h.prisma.providerHealthCheck.createMany({
      data: [at(2, true), at(1, false), at(30, false), at(200, true)],
    });
    await h.app.get(ProviderHealthService).checkAll();
    expect(await h.prisma.providerHealthCheck.count()).toBe(4); // one new, one pruned
    const path = `/providers/${demo.id}/health-history`;
    const { data } = await call<ProviderHealthHistoryDto>('GET', path);
    expect(data).toMatchObject({
      checks: 3,
      failures: 1,
      availability: 66.6,
      bucketMinutes: 15,
      recentFailures: [{ detail: 'HTTP 503' }],
    });
    expect(data.buckets).toHaveLength(3);
    expect(Object.values(data.buckets[0] ?? {})).toHaveLength(4);
    expect((await call<ProviderHealthHistoryDto>('GET', `${path}?hours=48`)).data.checks).toBe(4);
    expect((await call('GET', `${path}?hours=500`)).status).toBe(400);
    expect((await call('GET', '/providers/none/health-history')).status).toBe(404);
  });
});

describe('two processes', () => {
  // Less than the 5 s age limit of the caches, so only the Redis version can explain it.
  const within = async (condition: () => Promise<boolean>): Promise<number> => {
    const start = performance.now();
    while (!(await condition())) {
      if (performance.now() - start > 5_000) throw new Error('did not converge within 5 s');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return performance.now() - start;
  };

  it('sees weights and limits edited in the other one', async () => {
    const other = second.app.get(RoutingSettingsService);
    const weights = {
      costWeight: 11,
      reliabilityWeight: 22,
      latencyWeight: 33,
      capacityWeight: 44,
      balanceTolerance: 5,
    };
    expect((await other.get()).costWeight).not.toBe(11);
    await call('PUT', '/routing', weights);
    expect(await within(async () => (await other.get()).costWeight === 11)).toBeLessThan(2_500);

    const send = async () =>
      (await second.chat({}, { authorization: `Bearer ${API_KEY}` })).statusCode;
    expect(await send()).toBe(200);
    const created = await h.app.inject({
      method: 'POST',
      url: '/api/workspaces/current/rate-limits',
      headers: { cookie: 'session=admin' },
      payload: { scope: 'workspace', window: '1h', maxRequests: 1 },
    });
    expect(created.statusCode).toBe(201);
    expect(await within(async () => (await send()) === 429)).toBeLessThan(2_500);
  });
});
