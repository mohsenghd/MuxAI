#!/usr/bin/env node
// Project-local data services for machines without Docker: PostgreSQL (binaries from the
// `embedded-postgres` npm package) and a Redis-compatible server (Microsoft Garnet, run with
// the installed .NET runtime). Nothing is installed system-wide; everything lives under
// .data/ and .tools/ inside the repository and binds to 127.0.0.1 only.
//
// Usage: node infra/local/services.mjs <start|stop|status|createdb NAME|dropdb NAME|env>
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = path.join(ROOT, '.data');
const PG_DIR = path.join(DATA, 'postgres');
const PG_LOG = path.join(DATA, 'postgres.log');
const PG_PW_FILE = path.join(DATA, 'postgres.password');
const GARNET_PID = path.join(DATA, 'garnet.pid');
const GARNET_LOG = path.join(DATA, 'garnet.log');
const GARNET_VERSION = '2.2.14';
const GARNET_DLL = path.join(ROOT, '.tools', 'garnet', 'pkg', 'tools', 'net10.0', 'any', 'GarnetServer.dll');
const ENV_FILE = path.join(ROOT, '.env');

const PG_USER = 'muxai';
const DEV_DB = 'muxai_dev';

function readEnvFile() {
  const out = {};
  if (!fs.existsSync(ENV_FILE)) return out;
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const fileEnv = readEnvFile();
const PG_PORT = Number(process.env.MUXAI_PG_PORT ?? fileEnv.MUXAI_PG_PORT ?? 54320);
const REDIS_PORT = Number(process.env.MUXAI_REDIS_PORT ?? fileEnv.MUXAI_REDIS_PORT ?? 63790);

function pgBin(name) {
  const require = createRequire(import.meta.url);
  const wrapper = createRequire(require.resolve('embedded-postgres'));
  let dir = path.dirname(wrapper.resolve(`@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`));
  for (let i = 0; i < 5; i += 1) {
    const candidate = path.join(dir, 'native', 'bin', process.platform === 'win32' ? `${name}.exe` : name);
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error(`PostgreSQL binary "${name}" not found. Run "pnpm install" first.`);
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(800);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

async function waitForPort(port, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function pgPassword() {
  if (!fs.existsSync(PG_PW_FILE)) {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(PG_PW_FILE, randomBytes(18).toString('base64url'), { mode: 0o600 });
  }
  return fs.readFileSync(PG_PW_FILE, 'utf8').trim();
}

function databaseUrl(db = DEV_DB) {
  return `postgresql://${PG_USER}:${pgPassword()}@127.0.0.1:${PG_PORT}/${db}`;
}

function pgRunning() {
  if (!fs.existsSync(path.join(PG_DIR, 'PG_VERSION'))) return false;
  return spawnSync(pgBin('pg_ctl'), ['status', '-D', PG_DIR], { stdio: 'ignore' }).status === 0;
}

async function startPostgres() {
  fs.mkdirSync(DATA, { recursive: true });
  if (!fs.existsSync(path.join(PG_DIR, 'PG_VERSION'))) {
    pgPassword();
    const init = spawnSync(
      pgBin('initdb'),
      ['-D', PG_DIR, '-U', PG_USER, '-A', 'scram-sha-256', `--pwfile=${PG_PW_FILE}`, '-E', 'UTF8', '--locale=C'],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    if (init.status !== 0) throw new Error('initdb failed');
    console.log('postgres: initialised data directory');
  }
  if (pgRunning()) {
    console.log(`postgres: already running on 127.0.0.1:${PG_PORT}`);
  } else {
    if (await portOpen(PG_PORT)) throw new Error(`Port ${PG_PORT} is in use by another process. Set MUXAI_PG_PORT.`);
    const opts = `-p ${PG_PORT} -c listen_addresses=127.0.0.1 -c max_connections=200 -c shared_buffers=128MB`;
    // pg_ctl detaches the server; do not wait on its stdio.
    const child = spawn(pgBin('pg_ctl'), ['start', '-D', PG_DIR, '-l', PG_LOG, '-o', opts], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    child.unref();
    if (!(await waitForPort(PG_PORT, 30_000))) throw new Error(`postgres did not start; see ${PG_LOG}`);
    console.log(`postgres: started on 127.0.0.1:${PG_PORT}`);
  }
  await ensureDatabase(DEV_DB);
}

async function withAdminClient(fn) {
  const require = createRequire(import.meta.url);
  const { Client } = require('pg');
  // The port opens before PostgreSQL accepts queries ("the database system is starting up"),
  // and a pg Client cannot be reconnected, so every attempt needs a new one.
  let client;
  for (let attempt = 1; ; attempt += 1) {
    client = new Client({ connectionString: databaseUrl('postgres') });
    try { await client.connect(); break; } catch (error) {
      await client.end().catch(() => {});
      if (attempt >= 120) throw error;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  try { return await fn(client); } finally { await client.end(); }
}

function assertDbName(name) {
  if (!/^muxai_[a-z0-9_]{1,40}$/.test(name)) throw new Error('database name must match muxai_[a-z0-9_]+');
}

async function ensureDatabase(name) {
  assertDbName(name);
  await withAdminClient(async (client) => {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (rowCount === 0) {
      await client.query(`CREATE DATABASE ${name} ENCODING 'UTF8' TEMPLATE template0`);
      console.log(`postgres: created database ${name}`);
    }
  });
}

async function dropDatabase(name) {
  assertDbName(name);
  if (name === DEV_DB) throw new Error('refusing to drop the shared dev database (ASTRA only: use dropdb-dev)');
  await withAdminClient((client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  console.log(`postgres: dropped database ${name}`);
}

function stopPostgres() {
  if (!pgRunning()) return console.log('postgres: not running');
  const r = spawnSync(pgBin('pg_ctl'), ['stop', '-D', PG_DIR, '-m', 'fast', '-w'], { stdio: 'ignore' });
  console.log(r.status === 0 ? 'postgres: stopped' : 'postgres: stop failed');
}

function garnetPid() {
  if (!fs.existsSync(GARNET_PID)) return null;
  const pid = Number(fs.readFileSync(GARNET_PID, 'utf8').trim());
  try { process.kill(pid, 0); return pid; } catch { return null; }
}

async function startRedis() {
  if (garnetPid() && (await portOpen(REDIS_PORT))) return console.log(`redis (garnet): already running on 127.0.0.1:${REDIS_PORT}`);
  if (await portOpen(REDIS_PORT)) {
    return console.log(`redis: port ${REDIS_PORT} already answers; assuming an existing Redis-compatible server`);
  }
  if (!fs.existsSync(GARNET_DLL)) {
    throw new Error(
      `Garnet ${GARNET_VERSION} is not unpacked at .tools/garnet. Download garnet-server.${GARNET_VERSION}.nupkg from ` +
        'https://api.nuget.org/v3-flatcontainer/garnet-server/ and unzip it to .tools/garnet/pkg (see docs), ' +
        'or point REDIS_URL at an existing Redis.',
    );
  }
  fs.mkdirSync(DATA, { recursive: true });
  const log = fs.openSync(GARNET_LOG, 'a');
  const child = spawn(
    'dotnet',
    [GARNET_DLL, '--port', String(REDIS_PORT), '--bind', '127.0.0.1', '--lua', '--memory', '256m', '--index', '16m', '--page', '4m'],
    { stdio: ['ignore', log, log], detached: true, windowsHide: true },
  );
  child.unref();
  fs.writeFileSync(GARNET_PID, String(child.pid));
  if (!(await waitForPort(REDIS_PORT, 30_000))) throw new Error(`garnet did not start; see ${GARNET_LOG}`);
  console.log(`redis (garnet): started on 127.0.0.1:${REDIS_PORT}`);
}

function stopRedis() {
  const pid = garnetPid();
  if (!pid) return console.log('redis (garnet): not running');
  try { process.kill(pid); console.log('redis (garnet): stopped'); } catch { console.log('redis (garnet): stop failed'); }
  fs.rmSync(GARNET_PID, { force: true });
}

/** Create .env with generated local secrets on first run; never overwrite existing values. */
function ensureEnv() {
  const defaults = {
    MUXAI_MODE: 'demo',
    NODE_ENV: 'development',
    API_PORT: '4000',
    WEB_PORT: '3000',
    WEB_ORIGIN: 'http://localhost:3000',
    API_PUBLIC_URL: 'http://localhost:4000',
    NEXT_PUBLIC_API_URL: 'http://localhost:4000',
    MUXAI_PG_PORT: String(PG_PORT),
    MUXAI_REDIS_PORT: String(REDIS_PORT),
    DATABASE_URL: databaseUrl(),
    REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}`,
    API_KEY_PEPPER: randomBytes(32).toString('hex'),
    CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    STORAGE_DIR: './storage',
    LOG_LEVEL: 'info',
  };
  const existing = readEnvFile();
  const missing = Object.entries(defaults).filter(([k]) => !(k in existing));
  if (missing.length === 0) return;
  const header = fs.existsSync(ENV_FILE) ? '' : '# Local environment. Generated by infra/local/services.mjs. Never commit.\n';
  fs.appendFileSync(ENV_FILE, header + missing.map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  console.log(`env: wrote ${missing.length} missing key(s) to .env`);
}

async function status() {
  console.log(`postgres: ${pgRunning() ? `running on 127.0.0.1:${PG_PORT}` : 'stopped'}`);
  console.log(`redis:    ${(await portOpen(REDIS_PORT)) ? `answering on 127.0.0.1:${REDIS_PORT}` : 'stopped'}`);
}

const [command, arg] = process.argv.slice(2);
try {
  switch (command) {
    case 'start':
      await startPostgres();
      await startRedis();
      ensureEnv();
      break;
    case 'stop':
      stopRedis();
      stopPostgres();
      break;
    case 'status':
      await status();
      break;
    case 'createdb':
      await ensureDatabase(arg);
      console.log(databaseUrl(arg).replace(/:[^:@/]+@/, ':<password>@'));
      break;
    case 'dropdb':
      await dropDatabase(arg);
      break;
    case 'env':
      ensureEnv();
      break;
    default:
      console.log('Usage: node infra/local/services.mjs <start|stop|status|createdb NAME|dropdb NAME|env>');
      process.exitCode = 1;
  }
} catch (error) {
  console.error(`services: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
