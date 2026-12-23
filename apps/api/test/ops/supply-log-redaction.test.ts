// H9: whatever a supplier answers, no credential reaches a log line of the supply paths. A proxy in
// front of the synthetic supplier answers chat requests the way a careless upstream might: with the
// caller's own credential repeated in its error body.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { SessionPrincipal, SupplyAccountDto } from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type SyntheticSupplier,
} from '../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { SyntheticCatalogService } from '../../src/domains/gateway/synthetic-catalog.service.ts';
import { ApiKeyService } from '../../src/domains/identity/api-keys/api-key.service.ts';
// Points DATABASE_URL at the private test database.
import '../gateway/harness.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';

const DAY = 86_400_000;
const TOKEN = 'log-redaction-control-token';
const MODEL = SYNTHETIC_MODELS[0]!.id;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();

type Mode = 'pass' | 'echo' | 'echo-code' | 'drop';
let mode: Mode = 'pass';
let echoStatus = 500;
/** The `Authorization` values the supplier side received on chat requests. */
const received: string[] = [];

let supplier: SyntheticSupplier;
let proxy: Server;
let t: TestApp;
let operator: SessionClient;
let apiKey: string;
let workspaceId: string;
let providerId: string;
const supplierKeys: string[] = [];
const accounts: string[] = [];

async function forward(request: IncomingMessage, body: Buffer): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (name === 'host' || name === 'connection' || name === 'content-length') continue;
    if (typeof value === 'string') headers.set(name, value);
  }
  return fetch(`${supplier.url}${request.url}`, {
    method: request.method!,
    headers,
    ...(body.length > 0 ? { body } : {}),
  });
}

function startProxy(): Promise<string> {
  proxy = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const chat = request.url?.includes('chat') ?? false;
      const authorization = request.headers.authorization ?? '';
      if (chat) received.push(authorization);
      if (chat && mode === 'drop') {
        request.socket.destroy();
        return;
      }
      if (chat && mode !== 'pass') {
        const key = authorization.replace('Bearer ', '');
        response.writeHead(echoStatus, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            error: {
              message: `rejected: Authorization: ${authorization} api_key=${key}`,
              type: mode === 'echo-code' ? key : 'server_error',
              ...(mode === 'echo-code' ? { code: key } : {}),
            },
          }),
        );
        return;
      }
      void forward(request, Buffer.concat(chunks)).then(async (upstream) => {
        const headers = Object.fromEntries(upstream.headers);
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        response.writeHead(upstream.status, headers);
        response.end(Buffer.from(await upstream.arrayBuffer()));
      });
    });
  });
  return new Promise((resolve) => {
    proxy.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`),
    );
  });
}

async function ok<R = { id: string; version: number }>(
  method: 'POST' | 'PUT' | 'GET',
  path: string,
  body?: object,
): Promise<R> {
  const res = await operator.request(method, `/api/admin/supply${path}`, body);
  expect([200, 201], `${method} ${path}: ${res.statusCode}`).toContain(res.statusCode);
  return res.json<{ data: R }>().data;
}

/** The only serving account: its own agreement, so one failure does not block the next. */
async function source(): Promise<{ accountId: string; poolId: string }> {
  for (const previous of accounts.splice(0)) {
    await operator.request('POST', `/api/admin/supply/accounts/${previous}/routing`, {
      enabled: false,
    });
  }
  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Redaction ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Redaction ${randomUUID()}`,
    authorizedWorkspaceIds: [workspaceId],
  });
  const agreement = await ok('POST', '/agreements', {
    supplierId,
    name: `Redaction ${randomUUID()}`,
    validFrom: at(-1),
    validTo: at(90),
    apiDistributionAllowed: true,
    capacitySharing: 'UNRESTRICTED',
    customerScope: 'ANY',
  });
  await ok('POST', `/agreements/${agreement.id}/submit`);
  await ok('POST', `/agreements/${agreement.id}/approve`, {
    version: agreement.version,
    documentRef: 'DOC-1',
    attestation: 'I read the signed contract and it covers this use.',
  });
  const { id } = await ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: `Redaction ${randomUUID()}`,
    agreementId: agreement.id,
    providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
  });
  const [created] = await syntheticControl(supplier.url, TOKEN).accounts({
    accounts: [{ id: id.replaceAll(/[^a-z0-9]/gi, '') }],
  });
  supplierKeys.push(created!.apiKey);
  await ok('PUT', `/accounts/${id}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey: created!.apiKey } },
  });
  const term = await ok('POST', `/accounts/${id}/terms`, {
    startsAt: at(-1),
    endsAt: at(29),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '20',
  });
  await ok('POST', '/quota-definitions', {
    scope: 'ACCOUNT',
    scopeId: id,
    unit: 'REQUESTS',
    window: { kind: 'FIXED', seconds: 86_400 },
    allowance: '100',
  });
  await ok('POST', '/cost-rates', {
    accountId: id,
    termId: term.id,
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
  });
  await ok('POST', `/accounts/${id}/verify`);
  await ok('PUT', `/pools/${poolId}/members/${id}`, { weight: 1 });
  await ok('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'ready to serve' });
  await ok('POST', `/accounts/${id}/routing`, { enabled: true });
  accounts.push(id);
  return { accountId: id, poolId };
}

beforeAll(async () => {
  supplier = await startSyntheticSupplier({ port: 0, controlToken: TOKEN });
  const url = await startProxy();
  t = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: url } });
  operator = await login(t, await createUser(t, { isPlatformOperator: true }));
  ({ providerId } = await t.app.get(SyntheticCatalogService).ensure());
  await t.db.gatewayRateLimitRule.deleteMany();
  await t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId: MODEL, prices: SYNTHETIC_MODELS[0]!.suggestedPrices });
  const user = await createUser(t);
  workspaceId = await createWorkspaceWith(t, user);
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
  await new Promise((resolve) => proxy.close(resolve));
  await supplier.close();
});

const chat = (stream: boolean) =>
  t.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: {
      model: MODEL,
      max_tokens: 40,
      stream,
      messages: [{ role: 'user', content: 'Hello' }],
    },
  });

/** Everything an operator can read about failures: the log and the stored diagnostics. */
async function written(): Promise<string> {
  const [attempts, incidents, holds] = await Promise.all([
    t.db.gatewayAttempt.findMany({ where: { supplyAccountId: { not: null } } }),
    t.db.supplyIncident.findMany(),
    t.db.supplyEnforcementHold.findMany(),
  ]);
  return (
    t.logs() +
    JSON.stringify([attempts, incidents, holds], (_key, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    )
  );
}

function expectNoSecret(text: string): void {
  const secrets = [
    apiKey,
    apiKey.slice(apiKey.lastIndexOf('_') + 1),
    TOKEN,
    ...supplierKeys,
    ...supplierKeys.map((key) => key.slice(key.lastIndexOf('_') + 1)),
  ];
  // Not `toContain` on the text: a failure must not print it.
  expect(secrets.filter((secret) => text.includes(secret)).length).toBe(0);
  expect(/Bearer\s+(syn|mux)_/.test(text)).toBe(false);
}

it.each([
  ['a server error that repeats the Authorization header', 'echo', 500],
  ['a refused sign-in that repeats it', 'echo', 401],
  ['a restriction that repeats it', 'echo', 403],
  ['an exhausted quota that repeats it', 'echo', 429],
  ['a dropped connection', 'drop', 0],
] as const)('keeps credentials out of the log after %s', async (_name, answer, status) => {
  const { accountId, poolId } = await source();
  mode = answer;
  echoStatus = status;
  const seen = received.length;
  const res = await chat(false);
  mode = 'pass';
  expect(res.statusCode).toBeGreaterThanOrEqual(400);
  // The request did reach the supplier side with a credential that could have leaked.
  expect(received.slice(seen).some((value) => value.startsWith('Bearer syn_'))).toBe(true);
  const requestId = String(res.headers['x-request-id']);
  const text = await written();
  expectNoSecret(text);
  expectNoSecret(res.payload);
  expect(t.logs()).toContain(requestId);
  const attempt = await t.db.gatewayAttempt.findFirstOrThrow({ where: { requestId } });
  expect(attempt.supplyAccountId).toBe(accountId);
  // H9: the line of the failed attempt names the request, the source and its capacity reservation.
  expect(attempt.capacityReservationId).toBeTruthy();
  const line = t
    .logs()
    .split('\n')
    .find((l) => l.includes(`request=${requestId}`) && l.includes(`account=${accountId}`));
  expect(line).toContain(`pool=${poolId}`);
  expect(line).toContain(`capacityReservation=${attempt.capacityReservationId}`);
});

it('names request, account and pool when a source is passed over, and no credential', async () => {
  const { accountId, poolId } = await source();
  await ok('POST', '/quota-definitions', {
    scope: 'ACCOUNT',
    scopeId: accountId,
    unit: 'TOKENS_OUTPUT',
    window: { kind: 'FIXED', seconds: 86_400 },
    allowance: '1',
  });
  const res = await chat(false);
  expect(res.statusCode).toBeGreaterThanOrEqual(400);
  const lines = t.logs().split('\n');
  const line = lines.find((l) => l.includes(`account=${accountId}`) && l.includes(poolId));
  expect(line).toBeDefined();
  expect(line).toContain(String(res.headers['x-request-id']));
  expectNoSecret(await written());
});

it('keeps a credential out of the log when the supplier returns it as the error code', async () => {
  await source();
  const before = t.logs().length;
  mode = 'echo-code';
  echoStatus = 500;
  const res = await chat(false);
  mode = 'pass';
  expectNoSecret(res.payload);
  expectNoSecret(t.logs().slice(before));
  expectNoSecret(await written());
});
