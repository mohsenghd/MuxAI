// Gives the shared demo pool of a running developer stack exactly <n> identical SYNTHETIC accounts,
// for the recorded performance runs. Account 1 of the demo data stays, its two neighbours leave the
// pool, and n-1 copies of account 1 are set up through the operator API, as an operator would.
// The synthetic supplier is a local test fixture, not a real provider. Owner: ATLAS.
//
//   MUXAI_AGENT=perf node tests/perf/pool.mjs 10      (stack started on a fresh muxai_test_* database)
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { syntheticControl } from '../fixtures/synthetic-supplier/src/client.ts';

const root = path.resolve(import.meta.dirname, '..', '..');
const fail = (message) => {
  console.error(`pool: ${message}`);
  process.exit(2);
};
const size = Number(process.argv[2]);
if (!Number.isInteger(size) || size < 1 || size > 50) fail('usage: pool.mjs <accounts 1-50>');
const agent = process.env.MUXAI_AGENT;
if (!agent) fail('set MUXAI_AGENT: only a separate developer stack is changed');
const read = (file) => readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const state = JSON.parse(read(path.join(root, '.data', `pids-${agent}`, 'state.json')));
if (!state.databasePath?.startsWith('/muxai_test_'))
  fail('the stack is not on a muxai_test_* database');
if (state.muxaiMode === 'live' || !state.syntheticPort) fail('the stack has no synthetic supplier');

const env = Object.fromEntries(
  read(path.join(root, '.env'))
    .split(/\r?\n/)
    .map((line) => /^([A-Z0-9_]+)=(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => [match[1], match[2]]),
);
const supplier = syntheticControl(
  `http://127.0.0.1:${state.syntheticPort}`,
  env.SYNTHETIC_SUPPLIER_CONTROL_TOKEN || undefined,
);

const api = `http://127.0.0.1:${state.apiPort}`;
const origin = `http://localhost:${state.webPort}`;
const { users } = JSON.parse(read(path.join(root, '.local', `demo-credentials-${agent}.txt`)));
const [email, operator] = Object.entries(users).find(([, user]) => user.role === 'OPERATOR');
const login = await fetch(`${api}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin },
  body: JSON.stringify({ email, password: operator.password }),
});
if (login.status !== 200) fail(`operator sign-in: HTTP ${login.status}`);
const headers = {
  origin,
  cookie: login.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; '),
  'x-muxai-csrf': (await login.json()).data.csrfToken,
};
async function call(method, url, body) {
  const response = await fetch(`${api}/api/admin/supply/${url}`, {
    method,
    headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) fail(`${method} ${url}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text).data;
}

const accounts = await call('GET', 'accounts?pageSize=100');
const named = (name) => accounts.find((account) => account.displayName === name);
const first = named('Synthetic shared account 1') ?? fail('the demo accounts are not seeded');
const pool = (await call('GET', 'pools?pageSize=100')).find(
  (entry) => entry.name === 'Synthetic demo shared pool',
);
for (const name of ['Synthetic shared account 2', 'Synthetic shared account 3']) {
  const account = named(name);
  if (account?.poolIds.includes(pool.id))
    await call('DELETE', `pools/${pool.id}/members/${account.id}`);
}

// The same windows, concurrency, price and planning rate as account 1 of the demo seed.
const windows = [
  {
    key: 'requests_hourly',
    unit: 'REQUESTS',
    allowance: 100_000,
    kind: 'FIXED',
    sizeSeconds: 3_600,
  },
  {
    key: 'tokens_daily',
    unit: 'TOKENS_TOTAL',
    allowance: 200_000_000,
    kind: 'ROLLING',
    sizeSeconds: 86_400,
  },
];
const DAY_MS = 86_400_000;
for (let number = 2; number <= size; number += 1) {
  const displayName = `Synthetic perf account ${number}`;
  if (named(displayName)) continue;
  const supplierId = `perf-${number}`;
  const secret = randomBytes(24).toString('hex');
  await supplier.accounts({
    groups: [],
    accounts: [{ id: supplierId, secret, plan: 'synthetic-demo', windows, concurrency: 32 }],
  });
  const { id } = await call('POST', 'accounts', {
    displayName,
    agreementId: first.agreementId,
    providerId: first.providerId,
    supplyType: first.supplyType,
    planId: first.planId,
    maxConcurrency: 32,
    notes: 'Synthetic account of a performance run.',
  });
  await call('PUT', `accounts/${id}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey: `syn_${supplierId}_${secret}` } },
  });
  const startsAt = new Date(Date.now() - 60_000);
  await call('POST', `accounts/${id}/terms`, {
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + 365 * DAY_MS).toISOString(),
    purchasedAt: startsAt.toISOString(),
    currency: 'USD',
    price: '240',
    reference: `SYNTHETIC-PERF-${number}`,
  });
  for (const window of windows) {
    await call('POST', 'quota-definitions', {
      scope: 'ACCOUNT',
      scopeId: id,
      unit: window.unit,
      window: { kind: window.kind, seconds: window.sizeSeconds },
      allowance: String(window.allowance),
      label: `Synthetic perf: ${window.key}`,
      supplierKey: window.key,
    });
  }
  const [term] = await call('GET', `accounts/${id}/terms`);
  await call('POST', 'cost-rates', {
    accountId: id,
    termId: term.id,
    allowance: '2000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    allModels: false,
    models: [
      ['synthetic-chat-large', '0.10'],
      ['synthetic-chat-small', '0.01'],
    ].map(([modelId, rate]) => ({
      modelId,
      unitCosts: { input: rate, cachedInput: rate, cacheWrite: rate, output: rate },
    })),
    note: 'Synthetic planning rate of a performance run.',
  });
  await call('POST', `accounts/${id}/verify`);
  await call('PUT', `pools/${pool.id}/members/${id}`, { weight: 1, priority: 100, enabled: true });
  await call('POST', `accounts/${id}/routing`, { enabled: true });
  await call('POST', `accounts/${id}/transition`, { to: 'ACTIVE', reason: 'Performance run' });
  await call('POST', `accounts/${id}/refresh-quota`);
}

const members = (await call('GET', `pools/${pool.id}/members`)).filter((member) => member.enabled);
if (members.length !== size) fail(`the pool has ${members.length} enabled members, not ${size}`);
console.log(`pool: "${pool.name}" now has ${members.length} synthetic account(s)`);
