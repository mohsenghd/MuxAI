// Verification-only mock of the `/api` surface with contract-checked fixtures. It is never
// imported by the app. Run: node apps/web/test/mock-api/server.ts  (port 3101, web on 3100)
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  adminPaymentDtoSchema,
  apiKeyDtoSchema,
  billingOverviewDtoSchema,
  ledgerTransactionDtoSchema,
  meResponseSchema,
  modelDtoSchema,
  paymentDtoSchema,
  usageRecordDtoSchema,
  walletDtoSchema,
  type AdminPaymentDto,
  type ApiKeyDto,
} from '@muxai/contracts';

const PORT = Number(process.env.MOCK_PORT ?? 3101);
const ORIGIN = process.env.MOCK_ORIGIN ?? 'http://localhost:3100';
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();

const me = meResponseSchema.parse({
  user: { id: 'u1', email: 'operator@mock.test', name: 'اپراتور آزمایشی', locale: 'fa', isPlatformOperator: true },
  memberships: [
    { workspaceId: 'w1', workspaceName: 'شرکت نمونه آزمایشی', role: 'ADMIN', isReseller: true, status: 'ACTIVE' },
    { workspaceId: 'w2', workspaceName: 'Second Workspace', role: 'MEMBER', isReseller: false, status: 'ACTIVE' },
  ],
  activeWorkspaceId: 'w1',
  csrfToken: 'mock-csrf',
  mode: 'demo',
});

const wallet = walletDtoSchema.parse({ available: '9.999877000', reserved: '0.000000000', tomanPerUsd: '300000' });

const overview = billingOverviewDtoSchema.parse({
  wallet,
  spend30d: '1.284310000',
  requests30d: 412,
  dailySpend: Array.from({ length: 30 }, (_, i) => ({
    date: new Date(now - (29 - i) * 86_400_000).toISOString().slice(0, 10),
    amount: `0.0${String((i * 37) % 90).padStart(2, '0')}000000`,
    requests: (i * 7) % 29,
  })),
});

const models = ['demo-fast', 'demo-smart'].map((id, i) =>
  modelDtoSchema.parse({
    id: `muxai/${id}`,
    displayName: i ? 'Demo Smart' : 'Demo Fast',
    kind: 'CHAT',
    capabilities: { streaming: true, tools: true, structuredOutput: true, vision: i === 1, embeddings: false, image: false, audio: false, video: false },
    contextWindow: 128000,
    maxOutputTokens: 4096,
    prices: { input: '0.500000000', cachedInput: '0.100000000', cacheWrite: '0.000000000', output: '1.500000000' },
    demo: true,
  }),
);

const usage = Array.from({ length: 8 }, (_, i) =>
  usageRecordDtoSchema.parse({
    id: `ur${i}`,
    createdAt: ago(i + 0.2),
    requestId: `req_01hx${i}abcdef`,
    modelId: models[i % 2]!.id,
    funding: 'wallet',
    surface: 'api',
    userId: 'u1',
    apiKeyId: 'k1',
    outcome: i === 3 ? 'partial' : 'completed',
    inputTokens: 1200 + i * 31,
    cachedInputTokens: i === 1 ? 640 : 0,
    outputTokens: 310 + i * 11,
    reasoningTokens: 0,
    charged: '0.000123000',
    priceVersionId: 'pv1',
    usageSource: i === 3 ? 'estimated' : 'provider',
  }),
);

const transactions = [
  { type: 'SETTLE', availableDelta: '0.000000000', reservedDelta: '-0.000123000', relatedRequestId: 'req_01hx0abcdef', original: null },
  { type: 'RESERVE', availableDelta: '-0.004000000', reservedDelta: '0.004000000', relatedRequestId: 'req_01hx0abcdef', original: null },
  { type: 'PAYMENT', availableDelta: '10.000000000', reservedDelta: '0.000000000', relatedRequestId: null, original: { amount: '3000000', currency: 'TOMAN', tomanPerUsd: '300000' } },
].map((t, i) =>
  ledgerTransactionDtoSchema.parse({ id: `lt${i}`, createdAt: ago(i + 1), externalReference: i === 2 ? 'TRX-884213' : null, note: null, ...t }),
);

function payment(id: string, n: number, status: string, reference: string | null): AdminPaymentDto {
  return adminPaymentDtoSchema.parse({
    id,
    invoiceNumber: `INV-1405-${String(n).padStart(5, '0')}`,
    purpose: 'TOPUP',
    status,
    createdAt: ago(n * 5),
    submittedAt: reference ? ago(n * 4) : null,
    decidedAt: status === 'APPROVED' ? ago(n) : null,
    amountToman: '3000000',
    taxBps: 1000,
    taxToman: '300000',
    totalToman: '3300000',
    tomanPerUsd: '300000',
    creditUsd: '10.000000000',
    valueUsd: '10.000000000',
    bankReference: reference,
    hasProof: false,
    rejectionReason: null,
    subscriptionId: null,
    workspaceId: 'w1',
    workspaceName: 'شرکت نمونه آزمایشی',
    requestedByEmail: 'admin@mock.test',
    decidedByEmail: status === 'APPROVED' ? 'operator@mock.test' : null,
    ledgerTransactionId: status === 'APPROVED' ? 'lt2' : null,
    referenceUsedElsewhere: reference === 'TRX-990114',
  });
}
const payments = [
  payment('p3', 3, 'REQUESTED', null),
  payment('p2', 2, 'SUBMITTED', 'TRX-990114'),
  payment('p1', 1, 'APPROVED', 'TRX-884213'),
];

const keys: ApiKeyDto[] = [
  apiKeyDtoSchema.parse({
    id: 'k1', name: 'production-backend', prefix: 'mux_ab12cd…', status: 'ACTIVE', createdAt: ago(200), createdByUserId: 'u1', ownerUserId: null,
    expiresAt: null, lastUsedAt: ago(0.2), revokedAt: null, rotatedAt: null, spendingLimit: '25.000000000', allowedModels: null,
  }),
  apiKeyDtoSchema.parse({
    id: 'k0', name: 'old-ci', prefix: 'mux_99ff01…', status: 'REVOKED', createdAt: ago(900), createdByUserId: 'u1', ownerUserId: null,
    expiresAt: ago(-200), lastUsedAt: null, revokedAt: ago(100), rotatedAt: null, spendingLimit: null, allowedModels: ['muxai/demo-fast'],
  }),
];

let signedIn = false;

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
const data = (res: ServerResponse, value: unknown) => reply(res, 200, { data: value });
const page = (res: ServerResponse, rows: unknown[]) => reply(res, 200, { data: rows, nextCursor: null });
const fail = (res: ServerResponse, status: number, code: string) => reply(res, status, { error: { code, message: code } });

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', ORIGIN);
  res.setHeader('access-control-allow-credentials', 'true');
  res.setHeader('access-control-allow-headers', 'content-type, x-muxai-csrf');
  res.setHeader('access-control-allow-methods', 'GET, POST');
  if (req.method === 'OPTIONS') return void res.writeHead(204).end();
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (path === '/api/meta') return data(res, { mode: 'demo', version: 'mock' });
  if (path === '/api/auth/login') {
    const input = await body(req);
    if (input.password === 'wrong') return fail(res, 401, 'INVALID_CREDENTIALS');
    signedIn = true;
    res.setHeader('set-cookie', 'muxai_session=mock; Path=/; HttpOnly; SameSite=Lax');
    return data(res, me);
  }
  if (!signedIn || !req.headers.cookie?.includes('muxai_session=mock')) return fail(res, 401, 'UNAUTHENTICATED');
  if (req.method === 'POST' && req.headers['x-muxai-csrf'] !== 'mock-csrf') return fail(res, 403, 'FORBIDDEN');

  if (path === '/api/me') return data(res, me);
  if (path === '/api/auth/logout') {
    signedIn = false;
    return data(res, { ok: true });
  }
  if (path === '/api/models') return data(res, models);
  if (path === '/api/workspaces/current/api-keys') {
    if (req.method !== 'POST') return data(res, keys);
    const input = await body(req);
    const key = apiKeyDtoSchema.parse({
      ...keys[0], id: `k${keys.length}`, name: input.name, prefix: 'mux_mock00…', createdAt: new Date().toISOString(), lastUsedAt: null,
      expiresAt: input.expiresAt, spendingLimit: input.spendingLimit, allowedModels: input.allowedModels,
    });
    keys.unshift(key);
    return data(res, { apiKey: key, secret: 'mux_mock00_not-a-real-secret-fixture-only' });
  }
  const revoke = /api-keys\/([^/]+)\/revoke$/.exec(path);
  if (revoke) {
    const key = keys.find((k) => k.id === revoke[1])!;
    key.status = 'REVOKED';
    return data(res, key);
  }
  if (path === '/api/billing/wallet') return data(res, wallet);
  if (path === '/api/billing/overview') return data(res, overview);
  if (path === '/api/billing/usage') return page(res, usage.slice(0, Number(url.searchParams.get('limit') ?? 25)));
  if (path === '/api/billing/transactions') return page(res, transactions);
  const asCustomer = (p: AdminPaymentDto) => paymentDtoSchema.parse(p);
  if (path === '/api/billing/payments') {
    if (req.method !== 'POST') return page(res, payments.map(asCustomer));
    const created = payment(`p${payments.length + 1}`, payments.length + 1, 'REQUESTED', null);
    payments.unshift(created);
    return data(res, asCustomer(created));
  }
  const own = /^\/api\/billing\/payments\/([^/]+)(\/submit)?$/.exec(path);
  if (own) {
    const found = payments.find((p) => p.id === own[1]);
    if (!found) return fail(res, 404, 'NOT_FOUND');
    if (own[2]) Object.assign(found, { status: 'SUBMITTED', bankReference: (await body(req)).bankReference });
    return data(res, asCustomer(found));
  }
  if (path === '/api/admin/payments') {
    const status = url.searchParams.get('status');
    return page(res, payments.filter((p) => !status || p.status === status));
  }
  const decision = /^\/api\/admin\/payments\/([^/]+)\/(approve|reject)$/.exec(path);
  if (decision) {
    const found = payments.find((p) => p.id === decision[1])!;
    const input = await body(req);
    Object.assign(found, decision[2] === 'approve' ? { status: 'APPROVED' } : { status: 'REJECTED', rejectionReason: input.reason });
    return data(res, found);
  }
  return fail(res, 404, 'NOT_FOUND');
}).listen(PORT, 'localhost', () => console.warn(`mock API on http://localhost:${PORT}`));
