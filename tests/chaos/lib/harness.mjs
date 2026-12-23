// Shared parts of the chaos and soak scripts: a private test database, its own API and worker
// processes (killed only by the PID this harness got when it started them), HTTP helpers and an
// evidence file. Demo provider only. Owner: ATLAS.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { syntheticControl } from '../../fixtures/synthetic-supplier/src/client.ts';

export { sleep };
export const root = path.resolve(import.meta.dirname, '..', '..', '..');
const { Client } = createRequire(path.join(root, 'package.json'))('pg');

/** Shortest customer hold the settings allow, so that a stranded hold expires within a run. */
export const HOLD_TTL_SECONDS = 30;
const CSRF_HEADER = 'x-muxai-csrf';

function pgBin(name) {
  const require = createRequire(path.join(root, 'package.json'));
  const wrapper = createRequire(require.resolve('embedded-postgres'));
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  let dir = path.dirname(wrapper.resolve(`@embedded-postgres/${platform}-${process.arch}`));
  for (let i = 0; i < 5; i += 1) {
    const exe = process.platform === 'win32' ? `${name}.exe` : name;
    const candidate = path.join(dir, 'native', 'bin', exe);
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  throw new CannotRun(`PostgreSQL binary ${name} not found`);
}

export class CannotRun extends Error {}
export class Failed extends Error {}

function readDotEnv() {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) throw new CannotRun('.env is missing: run scripts/start.ps1 once');
  return Object.fromEntries(
    fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => /^([A-Z0-9_]+)=(.*)$/.exec(line))
      .filter(Boolean)
      .map((m) => [m[1], m[2]]),
  );
}

function options(extra) {
  const { values } = parseArgs({
    options: {
      name: { type: 'string', default: 'chaos' },
      'api-port': { type: 'string', default: '4148' },
      push: { type: 'boolean', default: false },
      'skip-build': { type: 'boolean', default: false },
      'synthetic-port': { type: 'string', default: '4145' },
      ...extra,
    },
  });
  if (!/^[a-z0-9_]{1,14}$/.test(values.name)) throw new CannotRun('--name: a-z, 0-9, _ (max 14)');
  return values;
}

const portFree = (port) =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

export class Harness {
  constructor(scenario, extraOptions = {}) {
    this.scenario = scenario;
    this.options = options(extraOptions);
    const { name } = this.options;
    const dotEnv = { ...readDotEnv() };
    if ((process.env.MUXAI_MODE ?? dotEnv.MUXAI_MODE) === 'live') {
      throw new CannotRun('MUXAI_MODE=live: chaos and load run against the demo provider only');
    }
    this.dotEnv = dotEnv;
    this.database = `muxai_test_${name}`;
    this.databaseUrl = dotEnv.DATABASE_URL.replace(/\/[^/?]+(\?.*)?$/, `/${this.database}$1`);
    this.agent = `ch_${name}`;
    this.port = Number(this.options['api-port']);
    this.api = `http://127.0.0.1:${this.port}`;
    this.origin = `http://localhost:${this.port + 1}`;
    this.apiDir = path.join(root, 'apps', 'api');
    this.dist = path.join(this.apiDir, `dist-${this.agent}`);
    this.env = {
      ...process.env,
      MUXAI_MODE: 'demo',
      MUXAI_AGENT: this.agent,
      API_HOST: '127.0.0.1',
      API_PORT: String(this.port),
      API_PUBLIC_URL: this.api,
      WEB_ORIGIN: this.origin,
      DATABASE_URL: this.databaseUrl,
      REDIS_KEY_PREFIX: `${name}:`,
      STORAGE_DIR: path.join(root, '.local', 'chaos', `storage-${name}`),
      NO_COLOR: '1',
      // Always this run's own address, also when nothing listens there: a seed against another
      // stack's synthetic supplier would replace that stack's account secrets.
      SYNTHETIC_SUPPLIER_URL: `http://127.0.0.1:${this.options['synthetic-port']}`,
      // Frequent capacity sweeps, so that a stranded hold is taken within a run.
      SUPPLY_SWEEP_INTERVAL_SECONDS: '10',
    };
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    this.evidenceDir = path.join(root, '.local', 'chaos');
    this.logDir = path.join(this.evidenceDir, `${scenario}-${stamp}`);
    this.evidenceFile = `${this.logDir}.md`;
    fs.mkdirSync(this.logDir, { recursive: true });
    this.children = new Map();
    process.on('exit', () => this.killAll());
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(2));
  }

  note(line) {
    const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
    console.log(text);
    fs.appendFileSync(this.evidenceFile, `${text}\n`);
  }

  // ---------- Setup ----------

  /**
   * PostgreSQL and Garnet of this run alone, on their own ports and data directory, so that a
   * scenario may stop them. Call before `prepare`. The shared data services are never touched.
   */
  async startPrivateData({ pgPort, redisPort }) {
    for (const port of [pgPort, redisPort]) {
      if (!(await portFree(port))) throw new CannotRun(`port ${port} is in use`);
    }
    const password = path.join(root, '.data', 'postgres.password');
    if (!fs.existsSync(password)) throw new CannotRun('.data/postgres.password is missing');
    const dir = path.join(this.logDir, 'data');
    this.privateData = { pgPort, redisPort, dir, pg: path.join(dir, 'postgres') };
    this.env.MUXAI_PG_PORT = String(pgPort);
    this.databaseUrl = this.databaseUrl.replace(/:\d+\//, `:${pgPort}/`);
    this.env.DATABASE_URL = this.databaseUrl;
    this.env.REDIS_URL = `redis://127.0.0.1:${redisPort}`;
    fs.mkdirSync(dir, { recursive: true });
    const init = spawnSync(
      pgBin('initdb'),
      [
        '-D',
        this.privateData.pg,
        '-U',
        'muxai',
        '-A',
        'scram-sha-256',
        `--pwfile=${password}`,
        '-E',
        'UTF8',
        '--locale=C',
      ],
      { stdio: 'ignore' },
    );
    if (init.status !== 0) throw new CannotRun('initdb of the private database server failed');
    await this.startData();
  }

  async startData() {
    const { pgPort, redisPort, pg, dir } = this.privateData;
    const options = `-p ${pgPort} -c listen_addresses=127.0.0.1 -c max_connections=200`;
    spawn(
      pgBin('pg_ctl'),
      ['start', '-D', pg, '-l', path.join(dir, 'postgres.log'), '-o', options],
      {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      },
    ).unref();
    const garnet = path.join(
      root,
      '.tools/garnet/pkg/tools/net10.0/any/GarnetServer.dll'.replaceAll('/', path.sep),
    );
    const args = [garnet, '--port', String(redisPort), '--bind', '127.0.0.1', '--lua'];
    this.spawnProcess('garnet', [...args, '--memory', '256m', '--index', '16m'], dir, 'dotnet');
    this.privateData.up = true;
    await this.waitFor('private PostgreSQL and Garnet', 40, async () => {
      return !(await portFree(pgPort)) && !(await portFree(redisPort));
    });
    // The port opens before PostgreSQL accepts queries.
    await this.waitFor('private PostgreSQL accepts queries', 40, async () => {
      const client = new Client({
        connectionString: this.databaseUrl.replace(/\/[^/?]+(\?.*)?$/, '/postgres$1'),
      });
      try {
        await client.connect();
        return true;
      } finally {
        await client.end().catch(() => undefined);
      }
    });
    this.note(`private PostgreSQL on ${pgPort} and Garnet on ${redisPort} started`);
  }

  /** By default as in a crash: PostgreSQL stops without a checkpoint. Garnet is killed. */
  async stopData(mode = 'immediate') {
    if (!this.privateData?.up) return;
    const stopped = spawnSync(
      pgBin('pg_ctl'),
      ['stop', '-D', this.privateData.pg, '-m', mode, '-w'],
      { stdio: 'ignore' },
    );
    if (stopped.status !== 0) throw new Failed('the private PostgreSQL did not stop');
    await this.kill('garnet');
    this.privateData.up = false;
    this.note(`private PostgreSQL stopped (${mode}), Garnet killed`);
  }

  createDatabase() {
    if (!this.privateData) {
      const testDb = path.join(root, 'packages', 'database', 'scripts', 'test-db.mjs');
      const push = this.options.push ? ['--push'] : [];
      this.required('database', [testDb, this.options.name, ...push]);
      return;
    }
    // test-db.mjs takes the URL from .env, which names the shared server.
    const services = path.join(root, 'infra', 'local', 'services.mjs');
    this.required('database', [services, 'createdb', this.database]);
    const dir = path.join(root, 'packages', 'database');
    const prisma = path.join(dir, 'node_modules', 'prisma', 'build', 'index.js');
    this.required('migrate', [prisma, 'migrate', 'deploy'], dir);
  }

  run(label, args, cwd = root) {
    const result = spawnSync(process.execPath, args, {
      cwd,
      env: this.env,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    fs.writeFileSync(path.join(this.logDir, `${label}.log`), `${result.stdout}${result.stderr}`);
    return { status: result.status, output: `${result.stdout}${result.stderr}`.trim() };
  }

  required(label, args, cwd) {
    const result = this.run(label, args, cwd);
    if (result.status !== 0) {
      throw new CannotRun(`${label} failed:\n${result.output.split('\n').slice(-15).join('\n')}`);
    }
    return result;
  }

  /** Fresh database, API build, demo seed (operator) and load-test workspaces with API keys. */
  async prepare({ workspaces = 3, supply = false } = {}) {
    if (!(await portFree(this.port))) {
      throw new CannotRun(`port ${this.port} is in use; choose another with --api-port`);
    }
    this.note(`scenario ${this.scenario}: database ${this.database}, API port ${this.port}`);
    this.createDatabase();
    if (!this.options['skip-build']) {
      const swc = path.join(this.apiDir, 'node_modules', '@swc', 'cli', 'bin', 'swc.js');
      const out = path.basename(this.dist);
      this.required(
        'build',
        [swc, 'src', '-d', out, '--strip-leading-paths', '--delete-dir-on-start'],
        this.apiDir,
      );
    }
    // Keys and passwords belong to one database; this one was just recreated.
    this.credentialsFile = path.join(root, '.local', `demo-credentials-${this.agent}.txt`);
    const dataset = path.join(this.evidenceDir, `dataset-${this.options.name}.json`);
    fs.rmSync(this.credentialsFile, { force: true });
    fs.rmSync(dataset, { force: true });
    // Before the seed, which registers its synthetic accounts with it.
    if (supply) await this.startSupplier();
    this.required('seed', [path.join(root, 'packages', 'database', 'seed', 'run.mjs')]);
    this.required(
      'perf-seed',
      [path.join(this.dist, 'perf-seed.js'), String(workspaces), dataset],
      this.apiDir,
    );
    this.dataset = JSON.parse(fs.readFileSync(dataset, 'utf8'));
    this.demo = JSON.parse(fs.readFileSync(this.credentialsFile, 'utf8'));
    this.db = new Client({ connectionString: this.databaseUrl });
    // A restart of PostgreSQL ends the connection; `query` opens a new one.
    this.db.on('error', () => (this.db = null));
    await this.db.connect();
    this.note('setup done');
  }

  async query(sql, values = []) {
    if (!this.db) {
      this.db = new Client({ connectionString: this.databaseUrl });
      this.db.on('error', () => (this.db = null));
      await this.db.connect();
    }
    return (await this.db.query(sql, values)).rows;
  }

  // ---------- Processes ----------

  spawnService(name, script) {
    const args = ['--enable-source-maps', path.join(this.dist, script)];
    return this.spawnProcess(name, args, this.apiDir);
  }

  spawnProcess(name, args, cwd, command = process.execPath) {
    const log = fs.openSync(path.join(this.logDir, `${name}.log`), 'a');
    const child = spawn(command, args, {
      cwd,
      env: this.env,
      stdio: ['ignore', log, log],
      windowsHide: true,
    });
    fs.closeSync(log);
    this.children.set(name, child);
    this.note(`${name} started (PID ${child.pid})`);
    return child;
  }

  alive(name) {
    const child = this.children.get(name);
    return Boolean(child && child.exitCode === null && child.signalCode === null);
  }

  /** Immediate termination, as in a crash. Only a process this harness started. */
  async kill(name) {
    const child = this.children.get(name);
    if (!this.alive(name)) throw new Failed(`${name} was not running when it was to be killed`);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    this.note(`${name} killed (PID ${child.pid})`);
  }

  killAll() {
    for (const [name, child] of this.children) if (this.alive(name)) child.kill('SIGKILL');
  }

  async waitFor(label, seconds, check) {
    const deadline = Date.now() + seconds * 1000;
    let last;
    while (Date.now() < deadline) {
      try {
        const value = await check();
        if (value) return value;
      } catch (error) {
        last = error;
      }
      await sleep(500);
    }
    throw new Failed(
      `${label}: not reached within ${seconds} s${last ? ` (${last.message})` : ''}`,
    );
  }

  /** The SYNTHETIC supplier (a local fixture), as a process of this run. */
  async startSupplier() {
    const port = Number(this.options['synthetic-port']);
    if (!(await portFree(port))) {
      throw new CannotRun(`port ${port} is in use; choose another with --synthetic-port`);
    }
    const cli = path.join(root, 'tests', 'fixtures', 'synthetic-supplier', 'src', 'cli.ts');
    this.spawnProcess('supplier', [cli, '--port', String(port)], root);
    this.supplier = syntheticControl(
      this.env.SYNTHETIC_SUPPLIER_URL,
      this.env.SYNTHETIC_SUPPLIER_CONTROL_TOKEN ?? this.dotEnv.SYNTHETIC_SUPPLIER_CONTROL_TOKEN,
    );
    await this.waitFor('synthetic supplier ready', 30, async () => {
      if (!this.alive('supplier')) throw new Error('the supplier exited; see supplier.log');
      return (await this.supplier.state()).synthetic === true;
    });
  }

  async startApi() {
    this.spawnService('api', 'main.js');
    await this.waitFor('API ready', 90, async () => {
      if (!this.alive('api')) throw new Error('the API process exited; see api.log');
      return (await fetch(`${this.api}/health/ready`)).status === 200;
    });
  }

  async startWorker() {
    const log = path.join(this.logDir, 'worker.log');
    const ready = () =>
      (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('jobs ready').length;
    const before = ready();
    this.spawnService('worker', 'worker.js');
    await this.waitFor('worker ready', 90, () => {
      if (!this.alive('worker')) throw new Error('the worker exited; see worker.log');
      return ready() > before;
    });
  }

  // ---------- HTTP ----------

  async signIn(email) {
    const password = this.demo.users[email]?.password;
    if (!password) throw new CannotRun(`no stored password for ${email}`);
    const response = await fetch(`${this.api}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: this.origin },
      body: JSON.stringify({ email, password }),
    });
    const body = await response.json();
    if (response.status !== 200) throw new Failed(`sign-in failed: HTTP ${response.status}`);
    const cookie = response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const headers = { cookie, origin: this.origin, [CSRF_HEADER]: body.data.csrfToken };
    return async (method, url, json, form) => {
      const res = await fetch(`${this.api}${url}`, {
        method,
        headers: json ? { ...headers, 'content-type': 'application/json' } : headers,
        body: json ? JSON.stringify(json) : form,
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
  }

  async operator() {
    const entry = Object.entries(this.demo.users).find(([, u]) => u.role === 'OPERATOR');
    return this.signIn(entry[0]);
  }

  async setHoldTtl() {
    const call = await this.operator();
    const res = await call('PATCH', '/api/admin/billing/settings', {
      reservationTtlSeconds: HOLD_TTL_SECONDS,
    });
    if (res.status !== 200) throw new CannotRun(`settings: HTTP ${res.status}`);
    this.note(`customer hold lifetime set to ${HOLD_TTL_SECONDS} s in this private database`);
  }

  chat({
    key = 0,
    content,
    stream = true,
    maxTokens = 100,
    signal,
    model = 'muxai-demo-small',
    headers = {},
  }) {
    const workspace = this.dataset.workspaces[key % this.dataset.workspaces.length];
    return fetch(`${this.api}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.apiKey.secret}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content }],
        max_tokens: maxTokens,
        stream,
      }),
      ...(signal ? { signal } : {}),
    });
  }

  holds(where = `status IN ('HELD','RECONCILE')`) {
    return this.query(
      `SELECT id, request_id AS "requestId", status::text AS status, amount::text AS amount,
              expires_at AS "expiresAt", status_reason AS reason
         FROM reservations WHERE ${where} ORDER BY created_at`,
    );
  }

  async walletReserved() {
    const [row] = await this.query(
      'SELECT COALESCE(SUM(reserved), 0)::text AS reserved FROM wallet_balances',
    );
    return row.reserved;
  }

  /** Kills the API in the middle of a streamed answer; returns the hold it leaves behind. */
  async killApiMidStream({ killName = 'api', model = undefined, headers = {} } = {}) {
    // Kept, so that a scenario can send exactly the same request again.
    this.midStreamRequest = {
      content: 'Chaos request. [[demo:tokens=600]] [[demo:chunk_delay=100]]',
      maxTokens: 700,
      headers,
      ...(model ? { model } : {}),
    };
    const response = await this.chat(this.midStreamRequest);
    if (!response.ok) throw new Failed(`stream refused: HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('"content"')) {
      const { done, value } = await reader.read();
      if (done) throw new Failed('the stream ended before the API could be killed');
      text += decoder.decode(value, { stream: true });
    }
    const held = await this.holds(`status = 'HELD'`);
    if (held.length !== 1) throw new Failed(`expected one HELD reservation, found ${held.length}`);
    this.note(`streaming; wallet reserved ${await this.walletReserved()} nUSD, 1 HELD reservation`);
    await this.kill(killName);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      // The broken connection is the expected outcome.
    }
    if (text.includes('[DONE]')) throw new Failed('the stream completed despite the kill');
    this.note('the client stream broke without [DONE]');
    return held[0];
  }

  /**
   * The supplier's side of the same: a capacity reservation in RECONCILE waits for an operator.
   * Nothing better is known after a crash, so the estimate is kept.
   */
  async resolveCapacity() {
    const [table] = await this.query(`SELECT to_regclass('supply_capacity_reservations') AS t`);
    if (!table.t) return 0;
    const rows = await this.query(
      `SELECT id FROM supply_capacity_reservations WHERE state = 'RECONCILE'`,
    );
    if (rows.length === 0) return 0;
    const call = await this.operator();
    for (const { id } of rows) {
      const res = await call('POST', `/api/admin/supply/capacity/reservations/${id}/resolve`, {
        outcome: 'KEEP_ESTIMATE',
        reason: `chaos ${this.scenario}: stranded by a killed process`,
      });
      if (res.status >= 300) throw new Failed(`resolving capacity ${id}: HTTP ${res.status}`);
    }
    this.note(
      `operator kept the estimate of ${rows.length} capacity reservation(s) through the API`,
    );
    return rows.length;
  }

  capacityOf(requestId) {
    return this.query(
      `SELECT state::text AS state, dispatched_at AS "dispatchedAt", state_reason AS reason
         FROM supply_capacity_reservations WHERE request_id = $1`,
      [requestId],
    );
  }

  /** A route may take that long, and a capacity reservation lives a minute longer. */
  async setSyntheticRouteTimeout(ms) {
    const call = await this.operator();
    const res = await call('PATCH', '/api/admin/routes/route_synthetic_chat_small', {
      totalTimeoutMs: ms,
    });
    if (res.status !== 200) throw new CannotRun(`route timeout: HTTP ${res.status}`);
  }

  /**
   * A hold of a dispatched request is parked (RECONCILE) by the sweeper and stays held until an
   * operator decides. This is that decision, through the operator API.
   */
  async resolveParkedHolds() {
    await this.resolveCapacity();
    const parked = await this.holds(`status = 'RECONCILE'`);
    if (parked.length === 0) return 0;
    const call = await this.operator();
    for (const hold of parked) {
      const res = await call('POST', `/api/admin/billing/reconciliation/holds/${hold.id}/resolve`, {
        action: 'release',
        supplierCost: null,
        reason: `chaos ${this.scenario}: stranded by a killed process`,
      });
      if (res.status >= 300) throw new Failed(`resolving ${hold.id}: HTTP ${res.status}`);
    }
    this.note(`operator released ${parked.length} parked hold(s) through the API`);
    return parked.length;
  }
}

/** Runs a scenario and ends with one PASS / FAIL line. Exit 0 pass, 1 fail, 2 could not run. */
export async function scenario(name, extraOptions, body) {
  let harness;
  let verdict = 'PASS';
  let detail;
  try {
    harness = new Harness(name, extraOptions);
    detail = (await body(harness)) ?? '';
  } catch (error) {
    verdict = error instanceof CannotRun ? 'COULD NOT RUN' : 'FAIL';
    detail = error instanceof Error ? error.message : String(error);
  }
  const line = `${verdict}: ${name}: ${detail}`;
  if (harness) {
    await harness.db?.end().catch(() => undefined);
    await harness.stopData().catch((error) => console.error(error.message));
    harness.killAll();
    if (harness.privateData && !harness.privateData.up) {
      fs.rmSync(harness.privateData.dir, { recursive: true, force: true, maxRetries: 5 });
    }
    fs.appendFileSync(harness.evidenceFile, `\n${line}\n`);
    console.log(`evidence: ${harness.evidenceFile} (logs beside it)`);
  }
  console.log(line);
  process.exit(verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2);
}
