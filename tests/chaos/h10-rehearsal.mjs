// H10: cold backup and restore of database, storage and keys, then both key rotations, with
// timings. Everything runs on its OWN PostgreSQL and Garnet and its own storage folder; the
// SYNTHETIC supplier (a local fixture) stays up throughout, as a real supplier would.
//   node tests/chaos/h10-rehearsal.mjs [--name chaos] [--api-port 4148] [--pg-port 4143]
//     [--redis-port 4144]
// The upgrade from Phase 1 is a separate rehearsal (docs/operations.md).
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Failed, scenario } from './lib/harness.mjs';
import { checkInvariants } from './lib/probes.mjs';

const MODEL = 'synthetic-chat-small';
const options = {
  'pg-port': { type: 'string', default: '4143' },
  'redis-port': { type: 'string', default: '4144' },
};

await scenario('h10-rehearsal', options, async (h) => {
  await h.startPrivateData({
    pgPort: Number(h.options['pg-port']),
    redisPort: Number(h.options['redis-port']),
  });
  const storage = path.join(h.logDir, 'storage');
  h.env.STORAGE_DIR = storage;
  await h.prepare({ supply: true });

  const start = async () => {
    await h.startApi();
    await h.startWorker();
  };
  const stopServices = async () => {
    await h.kill('api');
    await h.kill('worker');
  };
  const timed = async (label, work) => {
    const began = performance.now();
    const result = await work();
    h.note(`timing: ${label} ${((performance.now() - began) / 1000).toFixed(1)} s`);
    return result;
  };
  const served = async (key, expected = 200) => {
    const res = await h.chat({ key, model: MODEL, content: 'H10.', stream: false, maxTokens: 20 });
    await res.text();
    if (res.status !== expected)
      throw new Failed(`key ${key}: HTTP ${res.status}, not ${expected}`);
  };
  const tool = (label, script, args, expected) => {
    const result = h.run(label, [path.join(h.dist, script), ...args], h.apiDir);
    h.note(`${script} ${args.join(' ')}: exit ${result.status}`);
    if (result.status !== expected) {
      throw new Failed(`${script} ${args.join(' ')}: exit ${result.status}, not ${expected}`);
    }
  };
  /** Row count and content hash of every table of the application. */
  const tables = async () => {
    const names = await h.query(
      `SELECT table_name AS t FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    const out = {};
    for (const { t } of names) {
      const [row] = await h.query(
        `SELECT count(*)::int AS n, md5(coalesce(string_agg(h, '' ORDER BY h), '')) AS h
           FROM (SELECT md5(x::text) AS h FROM "${t}" x) s`,
      );
      out[t] = `${row.n}:${row.h}`;
    }
    return out;
  };
  const files = () =>
    fs
      .readdirSync(storage, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const full = path.join(entry.parentPath, entry.name);
        const hash = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        return `${path.relative(storage, full)} ${hash}`;
      })
      .sort();
  const disconnect = async () => {
    await h.db.end().catch(() => undefined);
    h.db = null;
  };

  await start();
  const member = await h.signIn('member@funded.demo.muxai.test');
  const form = new FormData();
  form.append('file', new Blob([`H10 document.\n`.repeat(20)]), 'h10.txt');
  const upload = await member('POST', '/api/studio/documents', undefined, form);
  if (upload.status >= 300) throw new Failed(`upload failed: HTTP ${upload.status}`);
  const documentReady = async () => {
    const who = await h.signIn('member@funded.demo.muxai.test');
    const list = await who('GET', '/api/studio/documents');
    return list.body.data.find((d) => d.id === upload.body.data.id)?.status === 'READY';
  };
  await h.waitFor('the document is ingested', 90, documentReady);
  for (const key of [0, 1, 2]) await served(key);
  await h.waitFor('settlements', 30, async () => (await h.walletReserved()) === '0');

  // ---------- Backup ----------
  const { pg, dir } = h.privateData;
  const backup = path.join(dir, 'backup');
  await stopServices();
  const before = await tables();
  const filesBefore = files();
  if (filesBefore.length === 0) throw new Failed('the storage folder is empty');
  await disconnect();
  await h.stopData('fast');
  await timed('cold copy of database and storage', () => {
    fs.cpSync(pg, path.join(backup, 'postgres'), { recursive: true });
    fs.cpSync(storage, path.join(backup, 'storage'), { recursive: true });
  });
  h.note(`backup: ${Object.keys(before).length} tables, ${filesBefore.length} stored file(s)`);

  // ---------- Life goes on, then the loss ----------
  await h.startData();
  await start();
  await served(0);
  await h.waitFor('settlements', 30, async () => (await h.walletReserved()) === '0');
  const lost = (await h.query('SELECT count(*)::int AS n FROM gateway_requests'))[0].n;
  await stopServices();
  await disconnect();
  await h.stopData('fast');

  // ---------- Restore ----------
  await timed('restore of database and storage', () => {
    fs.renameSync(pg, `${pg}.lost`);
    fs.renameSync(storage, `${storage}.lost`);
    fs.cpSync(path.join(backup, 'postgres'), pg, { recursive: true });
    fs.cpSync(path.join(backup, 'storage'), storage, { recursive: true });
  });
  await timed('data services up after the restore', () => h.startData());
  const after = await tables();
  const different = Object.keys(before).filter((t) => before[t] !== after[t]);
  if (different.length > 0) throw new Failed(`tables differ after the restore: ${different}`);
  if (files().join() !== filesBefore.join()) throw new Failed('stored files differ');
  const now = (await h.query('SELECT count(*)::int AS n FROM gateway_requests'))[0].n;
  if (now !== lost - 1) throw new Failed(`expected the later request to be gone, found ${now}`);
  h.note('every table and stored file as at the backup; the later request is gone, as expected');
  await timed('API and worker up after the restore', start);
  await served(0);
  if (!(await documentReady())) throw new Failed('the document is not there after the restore');
  h.note('a supply request is served and the document is listed');

  // A restore with the wrong server key must not look healthy.
  const oldKey = h.env.CREDENTIALS_ENCRYPTION_KEY ?? h.dotEnv.CREDENTIALS_ENCRYPTION_KEY;
  h.env.CREDENTIALS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  tool('wrong-key', 'reconcile.js', ['inventory'], 2);

  // ---------- Credential encryption key ----------
  h.env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS = oldKey;
  await stopServices();
  await timed('restart with a new encryption key', start);
  await served(0);
  tool('rotate-check-before', 'rotate-keys.js', ['credentials', '--check'], 1);
  await timed('rotate-keys credentials', () =>
    tool('rotate-credentials', 'rotate-keys.js', ['credentials'], 0),
  );
  tool('rotate-check-after', 'rotate-keys.js', ['credentials', '--check'], 0);
  delete h.env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS;
  await stopServices();
  await start();
  await served(0);
  tool('inventory-after-rotation', 'reconcile.js', ['inventory'], 0);
  h.note('the previous encryption key is removed; supplier credentials still open');

  // ---------- API key pepper ----------
  h.env.API_KEY_PEPPER_PREVIOUS = h.env.API_KEY_PEPPER ?? h.dotEnv.API_KEY_PEPPER;
  h.env.API_KEY_PEPPER = randomBytes(32).toString('hex');
  await stopServices();
  await start();
  await served(0);
  await served(1);
  // Key 2 (and the seeded keys nobody used) still need the previous pepper.
  tool('rotate-api-keys', 'rotate-keys.js', ['api-keys'], 1);
  delete h.env.API_KEY_PEPPER_PREVIOUS;
  await stopServices();
  await start();
  await served(0);
  await served(1);
  await served(2, 401);
  h.note('used keys moved to the new pepper; the unused one stopped with the old pepper');
  await h.waitFor('settlements', 30, async () => (await h.walletReserved()) === '0');
  return checkInvariants(h);
});
