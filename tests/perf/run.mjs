// Acceptance test L: graduated concurrent load against a running local developer stack, demo
// provider only, followed by the ledger reconciliation after every level. Owner: ATLAS.
//
//   MUXAI_AGENT=perf, stack started with a muxai_test_* database (see README.md beside this file)
//   node tests/perf/run.mjs
//
// PERF_LEVELS (default 5,20,50)  PERF_DURATION_SECONDS (20)  PERF_WORKSPACES (30)
// Exit code: 0 clean; 1 a request failed, money did not reconcile or a reservation stayed open.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { Client } = createRequire(path.join(root, 'package.json'))('pg');

const fail = (message) => {
  console.error(`perf: ${message}`);
  process.exit(2);
};
const positive = (name, fallback) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) fail(`${name} must be a positive whole number`);
  return value;
};

const agent = process.env.MUXAI_AGENT;
if (!agent) fail('set MUXAI_AGENT: the harness only loads a separate developer stack, never the main one');
let state;
try {
  state = JSON.parse(readFileSync(path.join(root, '.data', `pids-${agent}`, 'state.json'), 'utf8').replace(/^\uFEFF/, ''));
} catch {
  fail(`no running stack recorded for MUXAI_AGENT=${agent}; start it with scripts/start.ps1`);
}
if (!state.databasePath?.startsWith('/muxai_test_')) {
  fail(`that stack uses the database "${state.databasePath}"; only a muxai_test_* database is loaded`);
}

const dotEnv = Object.fromEntries(
  readFileSync(path.join(root, '.env'), 'utf8')
    .split(/\r?\n/)
    .map((line) => /^([A-Z0-9_]+)=(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => [match[1], match[2]]),
);
const databaseUrl = new URL(dotEnv.DATABASE_URL);
databaseUrl.host = state.databaseServer;
databaseUrl.pathname = state.databasePath;
const childEnv = { ...process.env, DATABASE_URL: databaseUrl.href, REDIS_KEY_PREFIX: state.redisKeyPrefix ?? '' };

const api = `http://127.0.0.1:${state.apiPort}`;
const web = `http://127.0.0.1:${state.webPort}`;
const origin = `http://localhost:${state.webPort}`;
const levels = (process.env.PERF_LEVELS ?? '5,20,50').split(',').map(Number);
if (levels.some((level) => !Number.isInteger(level) || level < 1)) fail('PERF_LEVELS must be whole numbers');
const durationMs = positive('PERF_DURATION_SECONDS', 20) * 1000;
const workspaceCount = positive('PERF_WORKSPACES', 30);

const meta = await (await fetch(`${api}/api/meta`)).json();
if (meta.data?.mode !== 'demo') fail('the API is not in demo mode; load is never sent to real providers');

function node(script, args = []) {
  const file = path.join(root, 'apps', 'api', state.apiDist, script);
  const result = spawnSync(process.execPath, ['--enable-source-maps', file, ...args], {
    cwd: path.join(root, 'apps', 'api'),
    env: childEnv,
    encoding: 'utf8',
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}`.trim() };
}

const datasetFile = path.join(root, '.local', `perf-${agent}.json`);
const seeded = node('perf-seed.js', [String(workspaceCount), datasetFile]);
if (seeded.status !== 0) fail(`dataset could not be created:\n${seeded.output}`);
console.log(seeded.output.split('\n').at(-1));
const dataset = JSON.parse(readFileSync(datasetFile, 'utf8'));

// The login limiter allows 50 attempts per address in 15 minutes, so only ten admins sign in.
const sessions = [];
for (const workspace of dataset.workspaces.slice(0, 10)) {
  const response = await fetch(`${api}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email: workspace.adminEmail, password: dataset.password }),
  });
  if (response.status !== 200) fail(`sign-in failed with HTTP ${response.status}`);
  sessions.push(response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; '));
}

const pick = (list) => list[Math.floor(Math.random() * list.length)];
// Half of the gateway traffic goes to one workspace, so its wallet sees concurrent operations.
const gatewayWorkspace = () => (Math.random() < 0.5 ? dataset.workspaces[0] : pick(dataset.workspaces));

async function chat(stream) {
  const started = performance.now();
  const response = await fetch(`${api}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gatewayWorkspace().apiKey.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'muxai-demo-small',
      messages: [{ role: 'user', content: 'Load test request. [[demo:tokens=60]]' }],
      max_tokens: 100,
      stream,
    }),
  });
  if (!response.ok) {
    await response.arrayBuffer();
    return { error: `HTTP ${response.status}` };
  }
  if (!stream) {
    await response.json();
    return { ms: performance.now() - started };
  }
  let firstMs = null;
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    text += decoder.decode(chunk, { stream: true });
    if (firstMs === null && text.includes('"content"')) firstMs = performance.now() - started;
  }
  if (!text.includes('data: [DONE]')) return { error: 'stream did not finish' };
  return { ms: performance.now() - started, firstMs };
}

const read = (base, url) => async () => {
  const started = performance.now();
  const response = await fetch(`${base}${url}`, { headers: { cookie: pick(sessions) } });
  await response.arrayBuffer();
  return response.ok ? { ms: performance.now() - started } : { error: `HTTP ${response.status}` };
};

const GATEWAY = [
  ['POST /v1/chat/completions', () => chat(false)],
  ['POST /v1/chat/completions (stream)', () => chat(true)],
];
const READS = [
  '/api/me',
  '/api/billing/wallet',
  '/api/billing/usage',
  '/api/billing/transactions',
  '/api/workspaces/current/api-keys',
]
  .map((url) => [`GET ${url}`, read(api, url)])
  .concat(['/en/overview', '/fa/billing'].map((url) => [`GET web ${url}`, read(web, url)]));

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const row = (name, values, errors) => {
  const sorted = [...values].sort((a, b) => a - b);
  const cell = (p) => (sorted.length ? Math.round(percentile(sorted, p)) : '-');
  return { operation: name, ok: sorted.length, errors, p50: cell(50), p95: cell(95), p99: cell(99) };
};

const db = new Client({ connectionString: databaseUrl.href });
await db.connect();
const one = async (sql, values = []) => (await db.query(sql, values)).rows[0];

console.log(
  `perf: ${os.cpus().length} logical CPUs, ${(os.freemem() / 2 ** 30).toFixed(1)} GiB free, database ${state.databasePath.slice(1)}`,
);
let failed = false;
for (const clients of levels) {
  const since = (await one('SELECT now() AS t')).t;
  const results = new Map([...GATEWAY, ...READS].map(([name]) => [name, { ms: [], errors: new Map() }]));
  const firstToken = [];
  const started = performance.now();
  await Promise.all(
    Array.from({ length: clients }, async (_, client) => {
      for (let turn = client; performance.now() - started < durationMs; turn += 1) {
        const [name, operation] = turn % 2 === 0 ? pick(GATEWAY) : pick(READS);
        const entry = results.get(name);
        const outcome = await operation().catch((error) => ({ error: error.cause?.code ?? error.name }));
        if (outcome.error) entry.errors.set(outcome.error, (entry.errors.get(outcome.error) ?? 0) + 1);
        else entry.ms.push(outcome.ms);
        if (outcome.firstMs !== undefined && outcome.firstMs !== null) firstToken.push(outcome.firstMs);
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;

  // Settlement may still be finishing for the last responses.
  let open;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    open = await one(
      `SELECT COALESCE(SUM(reserved), 0)::text AS reserved FROM wallet_balances WHERE workspace_id LIKE 'ws_perf_%'`,
    );
    if (open.reserved === '0') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const requests = await one(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status = 'COMPLETED' AND settlement = 'SETTLED')::int AS settled
       FROM gateway_requests WHERE workspace_id LIKE 'ws_perf_%' AND created_at >= $1`,
    [since],
  );
  const reconciliation = node('reconcile.js');

  const rows = [...results].map(([name, r]) =>
    row(name, r.ms, [...r.errors.values()].reduce((a, b) => a + b, 0)),
  );
  const ok = rows.reduce((a, r) => a + r.ok, 0);
  const errors = rows.reduce((a, r) => a + r.errors, 0);
  const gatewayOk = rows.slice(0, GATEWAY.length).reduce((a, r) => a + r.ok, 0);
  console.log(`\n=== ${clients} concurrent clients, ${seconds.toFixed(1)} s (times in ms)`);
  console.table([...rows, row('time to first token (stream)', firstToken, 0)]);
  console.log(
    `requests ${ok + errors}, errors ${errors} (${((100 * errors) / Math.max(1, ok + errors)).toFixed(2)}%), ` +
      `throughput ${((ok + errors) / seconds).toFixed(1)}/s, gateway ${(gatewayOk / seconds).toFixed(1)}/s`,
  );
  for (const [name, r] of results) {
    for (const [error, count] of r.errors) console.log(`  error: ${name}: ${error} x${count}`);
  }
  console.log(
    `gateway rows ${requests.total}, completed and settled ${requests.settled}, client successes ${gatewayOk}, ` +
      `open reserved ${open.reserved}`,
  );
  console.log(reconciliation.output.split('\n').at(-1));
  if (errors > 0 || reconciliation.status !== 0 || open.reserved !== '0' || requests.settled !== gatewayOk) {
    failed = true;
  }
}
await db.end();
console.log(failed ? '\nperf: FAILED (see above)' : '\nperf: clean at every level');
process.exit(failed ? 1 : 0);
