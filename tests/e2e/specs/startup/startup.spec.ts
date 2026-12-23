// Acceptance test A through the real API of a running, seeded stack (scripts/start.ps1).
// Run it again after stop.ps1 + start.ps1: the seeded credits must still be there, once each.
// Credentials are read from the local git-ignored file and are never printed or copied.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext } from '@playwright/test';

interface Credentials {
  users: Record<string, { password: string | null }>;
  apiKeys: Record<string, { apiKeyId: string; secret: string }>;
}

const apiUrl = process.env.E2E_API_URL ?? 'http://localhost:4000';
const origin = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const here = path.dirname(fileURLToPath(import.meta.url));
const credentialsFile =
  process.env.E2E_CREDENTIALS_FILE ?? path.resolve(
    here,
    '..',
    '..',
    '..',
    '..',
    '.local',
    process.env.MUXAI_AGENT ? `demo-credentials-${process.env.MUXAI_AGENT}.txt` : 'demo-credentials.txt',
  );

const FUNDED = 'ws_demo_funded';
const ADMIN = 'admin@funded.demo.muxai.test';

// Traces would record passwords, cookies and the API key into test-results.
test.use({ trace: 'off', screenshot: 'off' });

const credentials = (): Credentials => JSON.parse(readFileSync(credentialsFile, 'utf8')) as Credentials;

/** "14.970053000" -> nano-USD. Money is compared as integers only. */
const nano = (value: string): bigint => BigInt(value.replace('.', ''));

async function signIn(context: APIRequestContext, email: string): Promise<void> {
  const password = credentials().users[email]?.password;
  expect(Boolean(password), `no stored password for ${email}`).toBe(true);
  const response = await context.post('/api/auth/login', { data: { email, password } });
  expect(response.status(), `sign-in of ${email}`).toBe(200);
}

async function get<T>(context: APIRequestContext, url: string): Promise<T> {
  const response = await context.get(url);
  expect(response.status(), url).toBe(200);
  return ((await response.json()) as { data: T }).data;
}

async function allPages<T>(context: APIRequestContext, url: string): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;
  do {
    const response = await context.get(`${url}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(response.status(), url).toBe(200);
    const page = (await response.json()) as { data: T[]; nextCursor: string | null };
    rows.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return rows;
}

interface Me {
  user: { email: string; isPlatformOperator: boolean };
  memberships: { workspaceId: string; role: string; isReseller: boolean }[];
  activeWorkspaceId: string | null;
  mode: string;
}

const ROLES = [
  { email: 'operator@demo.muxai.test', operator: true, workspaceId: null, role: null, reseller: false },
  { email: ADMIN, operator: false, workspaceId: FUNDED, role: 'ADMIN', reseller: false },
  { email: 'member@funded.demo.muxai.test', operator: false, workspaceId: FUNDED, role: 'MEMBER', reseller: false },
  {
    email: 'admin@reseller.demo.muxai.test',
    operator: false,
    workspaceId: 'ws_demo_reseller',
    role: 'ADMIN',
    reseller: true,
  },
];

for (const expected of ROLES) {
  test(`signs in as ${expected.email}`, async ({ playwright }) => {
    const context = await playwright.request.newContext({ baseURL: apiUrl, extraHTTPHeaders: { origin } });
    await signIn(context, expected.email);
    const me = await get<Me>(context, '/api/me');
    expect(me.user).toMatchObject({ email: expected.email, isPlatformOperator: expected.operator });
    expect(me.activeWorkspaceId).toBe(expected.workspaceId);
    expect(me.mode).toBe('demo');
    if (expected.workspaceId) {
      expect(me.memberships).toContainEqual(
        expect.objectContaining({ workspaceId: expected.workspaceId, role: expected.role, isReseller: expected.reseller }),
      );
    }
    await context.dispose();
  });
}

test('the seeded credit exists exactly once', async ({ playwright }) => {
  const admin = await playwright.request.newContext({ baseURL: apiUrl, extraHTTPHeaders: { origin } });
  await signIn(admin, ADMIN);
  const transactions = await allPages<{ type: string; availableDelta: string; externalReference: string | null }>(
    admin,
    '/api/billing/transactions',
  );
  const funding = transactions
    .filter((t) => t.type === 'PAYMENT')
    .map((t) => [t.externalReference, t.availableDelta])
    .sort();
  expect(funding).toEqual([
    ['DEMOFUNDED0001', '10.000000000'],
    ['DEMOFUNDED0002', '5.000000000'],
  ]);
  await admin.dispose();
});

test('a streamed /v1 request debits the wallet by exactly the recorded charge', async ({ playwright }) => {
  const admin = await playwright.request.newContext({ baseURL: apiUrl, extraHTTPHeaders: { origin } });
  await signIn(admin, ADMIN);
  const before = await get<{ available: string; reserved: string }>(admin, '/api/billing/wallet');

  const secret = credentials().apiKeys[FUNDED]?.secret;
  expect(Boolean(secret), 'no stored API key for the funded workspace').toBe(true);
  const customer = await playwright.request.newContext({
    baseURL: apiUrl,
    extraHTTPHeaders: { authorization: `Bearer ${secret}` },
  });
  const response = await customer.post('/v1/chat/completions', {
    data: {
      model: 'muxai-demo-large',
      messages: [{ role: 'user', content: 'Startup check: reply with one short sentence.' }],
      max_tokens: 200,
      stream: true,
      stream_options: { include_usage: true },
    },
  });
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('text/event-stream');
  const requestId = response.headers()['x-request-id'];
  const frames = (await response.text())
    .split('\n\n')
    .filter((f) => f.startsWith('data: '))
    .map((f) => f.slice('data: '.length));
  expect(frames.at(-1)).toBe('[DONE]');
  const chunks = frames.slice(0, -1).map(
    (f) =>
      JSON.parse(f) as {
        choices: { delta: { content?: string } }[];
        usage?: { completion_tokens: number } | null;
      },
  );
  expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('').length).toBeGreaterThan(0);
  const streamed = chunks.find((c) => c.usage)?.usage;
  expect(streamed?.completion_tokens).toBeGreaterThan(0);

  const records = await get<{ requestId: string; charged: string; outputTokens: number }[]>(
    admin,
    '/api/billing/usage',
  );
  const record = records.find((r) => r.requestId === requestId);
  expect(record, 'usage record of this request').toBeDefined();
  expect(record?.outputTokens).toBe(streamed?.completion_tokens);
  const charged = nano(record?.charged ?? '0.000000000');
  expect(charged > 0n).toBe(true);

  const after = await get<{ available: string; reserved: string }>(admin, '/api/billing/wallet');
  expect(nano(before.available) - nano(after.available)).toBe(charged);
  expect(after.reserved).toBe(before.reserved);
  await customer.dispose();
  await admin.dispose();
});
