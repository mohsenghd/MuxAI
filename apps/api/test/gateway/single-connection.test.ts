// Every write of the gateway and of supply routing on a pool of one connection: inside a
// transaction nothing may ask for a second one. All other areas are the real ones.
import './harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionPrincipal } from '@muxai/contracts';
import { DEMO_MODELS, SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  type SyntheticSupplier,
} from '../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { BatchService } from '../../src/domains/gateway/batch/batch.service.ts';
import { GatewayJobsService } from '../../src/domains/gateway/jobs/gateway-jobs.service.ts';
import { InterruptedRequestsJob } from '../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { RetentionJob } from '../../src/domains/gateway/jobs/retention.job.ts';
import { SyntheticCatalogService } from '../../src/domains/gateway/synthetic-catalog.service.ts';
import { ApiKeyService } from '../../src/domains/identity/api-keys/api-key.service.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';
import { unservedWrites } from '../single-connection.ts';

const CONTROLLERS = [
  'ProvidersController',
  'CatalogAdminController',
  'WorkspaceRateLimitsController',
  'AdminRateLimitsController',
  'SupplyRoutingController',
  'OpenAiController',
  'AnthropicController',
  'GeminiController',
  'BatchController',
];
const LARGE = DEMO_MODELS.find(({ id }) => id === 'muxai-demo-large')!;
const EMBED = DEMO_MODELS.find(({ id }) => id === 'muxai-demo-embed')!;
const messages = [{ role: 'user', content: 'Hello' }];
type Method = Parameters<SessionClient['request']>[0];

describe('gateway and routing on a single database connection', () => {
  let supplier: SyntheticSupplier;
  let t: TestApp;
  let operator: SessionClient;
  let member: SessionClient;
  let apiKey: string;
  let workspaceId: string;

  beforeAll(async () => {
    supplier = await startSyntheticSupplier({ port: 0, controlToken: 'single-connection' });
    t = await startTestApp({
      singleConnection: true,
      env: { SYNTHETIC_SUPPLIER_URL: supplier.url },
    });
    operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    await t.app.get(SyntheticCatalogService).ensure();
    await t.db.gatewayRateLimitRule.deleteMany();
    const pricing = t.app.get(PricingService);
    for (const { id, suggestedPrices } of [LARGE, EMBED])
      await pricing.publishPublicPrice(null, { modelId: id, prices: suggestedPrices });

    const user = await createUser(t);
    workspaceId = await createWorkspaceWith(t, user);
    member = await login(t, user);
    const admin: SessionPrincipal = {
      kind: 'session',
      userId: user.userId,
      sessionId: 'test',
      workspaceId,
      role: 'ADMIN',
      isPlatformOperator: false,
      workspaceIsReseller: false,
    };
    const payments = t.app.get(PaymentsService);
    const payment = await payments.create(admin, { purpose: 'TOPUP', amountToman: '30000000' });
    await payments.submit(admin, payment.id, `ref-${randomUUID()}`);
    await payments.approve({ ...admin, isPlatformOperator: true }, payment.id);
    apiKey = (await t.app.get(ApiKeyService).create(workspaceId, admin, { name: 'k' })).secret;
  });
  afterAll(async () => {
    await t.app.close();
    await supplier.close();
  });

  async function call<R = { id: string }>(
    client: SessionClient,
    method: Method,
    path: string,
    body?: object,
  ): Promise<R> {
    const res = await client.request(method, `/api${path}`, body);
    expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
    return res.json<{ data: R }>().data;
  }
  const admin = <R = { id: string }>(method: Method, path: string, body?: object) =>
    call<R>(operator, method, `/admin${path}`, body);
  const send = (url: string, payload?: object, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: payload ? 'POST' : 'GET',
      url,
      headers: { authorization: `Bearer ${apiKey}`, ...headers },
      ...(payload ? { payload } : {}),
    });
  const served = async (...request: Parameters<typeof send>) => {
    const res = await send(...request);
    expect(res.statusCode, `${request[0]}: ${res.body}`).toBe(200);
    return res;
  };

  it('providers, their keys and their money', async () => {
    const { id } = await admin('POST', '/providers', {
      kind: 'openai_compatible',
      name: `One ${randomUUID()}`,
      baseUrl: 'https://api.example.com/v1',
    });
    const path = `/providers/${id}`;
    await admin('PUT', `${path}/credentials`, { credentials: { apiKey: 'test-value-1' } });
    await admin('PATCH', path, { name: `Two ${randomUUID()}` });
    // To another host: the check for supply accounts runs inside the transaction.
    await admin('PATCH', path, { baseUrl: 'https://api.example.org/v1' });
    await admin('PUT', `${path}/credentials`, { credentials: { apiKey: 'test-value-2' } });
    await admin('DELETE', `${path}/credentials`);
    await admin('POST', `${path}/credit-purchases`, { amount: '10' });
    await admin('POST', `${path}/confirmed-balances`, { amount: '5' });
    // Refused by the supplier's own model list: an answer about the key, not a failed call.
    await admin('PATCH', path, { baseUrl: `${supplier.url}/v1` });
    await admin('PUT', `${path}/credentials`, { credentials: { apiKey: 'test-value-3' } });
    expect(await admin('POST', `${path}/check`)).toMatchObject({ ok: false });
    expect(await admin('POST', `${path}/supplier-balance`)).toMatchObject({
      reason: 'NOT_DOCUMENTED',
    });
    for (const read of [
      '/provider-kinds',
      '/providers',
      path,
      `${path}/health-history`,
      `${path}/credit-entries`,
    ])
      await admin('GET', read);
  });

  it('models, routes and costs', async () => {
    const provider = await t.db.gatewayProvider.create({
      data: {
        kind: 'openai_compatible',
        name: randomUUID(),
        baseUrl: 'https://api.example.com/v1',
      },
    });
    const model = await admin('POST', '/models', {
      id: `m-${randomUUID()}`,
      displayName: 'M',
      capabilities: LARGE.capabilities,
      contextWindow: 1_000,
      maxOutputTokens: 100,
    });
    await admin('PATCH', `/models/${model.id}`, { displayName: 'N' });
    const route = await admin('POST', '/routes', {
      modelId: model.id,
      providerId: provider.id,
      upstreamModel: 'x',
    });
    await admin('POST', `/routes/${route.id}/costs`, {
      supplierPrices: { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' },
    });
    await admin('PATCH', `/routes/${route.id}`, { enabled: true });
    await admin('PATCH', `/routes/${route.id}`, { enabled: false });
    await admin('PUT', '/routing', await admin<object>('GET', '/routing'));
    for (const read of [
      '/models',
      `/routes/${route.id}/costs`,
      '/gateway/health',
      '/gateway/route-usage',
    ])
      await admin('GET', read);
  });

  it('rate limits of the operator and of a workspace', async () => {
    const rule = { scope: 'workspace', window: '1m', maxRequests: 1_000_000 };
    for (const [client, path, extra] of [
      [operator, '/admin/rate-limits', { workspaceId }],
      [member, '/workspaces/current/rate-limits', {}],
    ] as const) {
      const { id } = await call(client, 'POST', path, { ...rule, ...extra });
      await call(client, 'PATCH', `${path}/${id}`, { maxRequests: 2_000_000 });
      await call(client, 'GET', path);
      await call(client, 'DELETE', `${path}/${id}`);
    }
    await call(member, 'GET', '/limits');
  });

  it('routing policies of a pool and of a model, and the simulator', async () => {
    const pool = await admin('POST', '/supply/pools', {
      name: `One ${randomUUID()}`,
      authorizedWorkspaceIds: [workspaceId],
    });
    // A policy cannot be deleted: a model of its own keeps it out of the other suites.
    const own = await t.db.aiModel.create({
      data: {
        id: `m-${randomUUID()}`,
        displayName: 'M',
        kind: 'CHAT',
        capabilities: {},
        enabled: true,
      },
    });
    const modelId = SYNTHETIC_MODELS[0]!.id;
    const request = { modelId, workspaceId };
    for (const [scope, scopeId, strategies] of [
      ['POOL', pool.id, ['PRIORITY', 'ROUND_ROBIN']],
      ['MODEL', own.id, ['SUBSCRIPTION_PREFERRED', 'API_PREFERRED']],
    ] as const) {
      const draft = async () =>
        (
          await admin('POST', '/supply/routing/policies', {
            scope,
            scopeId,
            strategy: strategies[0],
          })
        ).id;
      const [kept, given] = [await draft(), await draft()];
      const path = `/supply/routing/policies/${kept}`;
      await admin('PATCH', path, { strategy: strategies[1] });
      await admin('POST', `${path}/preview`, {
        ...request,
        modelId: scope === 'MODEL' ? scopeId : modelId,
      });
      await admin('POST', `${path}/activate`);
      await admin('POST', `/supply/routing/policies/${given}/discard`);
      await admin('GET', path);
    }
    await admin('POST', '/supply/routing/simulate', request);
    await admin('POST', '/supply/routing/preview-distribution', { ...request, requests: 5 });
    for (const read of ['routing/policies', 'routing/distribution', 'health'])
      await admin('GET', `/supply/${read}`);
  });

  it('incidents', async () => {
    const now = new Date();
    const { id } = await t.db.supplyIncident.create({
      data: {
        accountId: randomUUID(),
        failureClass: 'POLICY_RESTRICTION',
        code: 'policy_restriction',
        detail: 'test',
        openedAt: now,
        lastSeenAt: now,
        openKey: randomUUID(),
      },
    });
    await admin('POST', `/supply/incidents/${id}/acknowledge`);
    await admin('POST', `/supply/incidents/${id}/resolve`, { resolution: 'looked at it' });
    await admin('GET', `/supply/incidents/${id}`);
    await admin('GET', '/supply/incidents');
  });

  it('customer requests, with and without an idempotency key', async () => {
    const chat = { model: LARGE.id, max_tokens: 20, messages };
    const key = { 'idempotency-key': randomUUID() };
    await served('/v1/chat/completions', chat);
    await served('/v1/chat/completions', { ...chat, stream: true });
    const first = await served('/v1/chat/completions', chat, key);
    const again = await send('/v1/chat/completions', chat, key);
    expect(again.statusCode, again.body).toBe(409);
    await served('/v1/responses', { model: LARGE.id, max_output_tokens: 20, input: 'Hello' });
    await served('/v1/embeddings', { model: EMBED.id, input: 'Hello' });
    await served('/v1/messages', chat);
    await served(`/v1beta/models/${LARGE.id}:generateContent`, {
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
    });
    for (const read of ['/v1/models', `/v1/models/${LARGE.id}`, '/v1beta/models'])
      await served(read);

    const requestId = String(first.headers['x-request-id']);
    await admin('GET', `/supply/routing/decisions/${requestId}`);
    await admin('GET', '/supply/routing/decisions');
  });

  it('answers every one of several repeats at once', async () => {
    const key = { 'idempotency-key': randomUUID() };
    const answers = await Promise.all(
      Array.from({ length: 8 }, () =>
        send('/v1/chat/completions', { model: LARGE.id, max_tokens: 20, messages }, key),
      ),
    );
    expect(answers.map((res) => res.statusCode).sort()).toEqual([200, ...Array(7).fill(409)]);
  });

  it('batches', async () => {
    const create = async (headers?: Record<string, string>) =>
      (
        await served(
          '/v1/batches',
          {
            endpoint: '/v1/chat/completions',
            requests: ['a', 'b'].map((custom_id) => ({
              custom_id,
              body: { model: LARGE.id, max_tokens: 20, messages },
            })),
          },
          headers,
        )
      ).json<{ id: string }>().id;
    const key = { 'idempotency-key': randomUUID() };
    const id = await create(key);
    expect(await create(key)).toBe(id);
    await served(`/v1/batches/${await create()}/cancel`, {});
    await t.app.get(BatchService).runWaiting();
    expect((await served(`/v1/batches/${id}`)).json()).toMatchObject({ status: 'completed' });
    await served(`/v1/batches/${id}/results`);
    await served('/v1/batches');
  });

  it('background jobs', async () => {
    await t.app.get(GatewayJobsService).confirmSettlements();
    await t.app.get(InterruptedRequestsJob).run();
    await t.app.get(RetentionJob).run();
  });

  it('has covered every route that changes something', () => {
    expect(unservedWrites(t, CONTROLLERS)).toEqual([]);
  });
});
