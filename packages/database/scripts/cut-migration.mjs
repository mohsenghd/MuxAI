// Cut a consolidated migration. ORION only; never edit a migration that has been applied.
// Usage: node packages/database/scripts/cut-migration.mjs <name> [--dry-run] [--nullable=<table>.<column>]
//          [--enum-values=<type>.<VALUE>,...] [--constraints=<table>.<name>,...] [--sql-out=<file>]
//   --nullable approves exactly one relaxation, DROP NOT NULL on that column, after ASTRA agreed.
//   --enum-values approves exactly these ALTER TYPE ... ADD VALUE statements, after ASTRA agreed.
//              PostgreSQL cannot use a new value in the transaction that adds it: stops when
//              another statement about a table with a column of that type names the value.
//   --constraints approves exactly these changed or removed constraints, indexes or triggers of
//              the existing migrations, after ASTRA agreed. The domain SQL files drop and re-add
//              theirs every time, so the definitions before and after are compared.
//   --dry-run  write no migration; print the diff.
//   --sql-out  also write the complete SQL there, for a rehearsal on a copy database.
// Before anything is written, the result is applied to a database built from the existing migrations.
// Stops when the diff changes or removes anything that exists; such a step is written by hand.
//
// migration.sql = Prisma diff (state of the existing migrations -> schema files on disk)
//               + every apps/api/src/domains/*/sql/*.sql verbatim (idempotent, name order).
// The previous state is built in the scratch database muxai_test_migration_scratch.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(pkgDir, '..', '..');
const name = process.argv[2];
if (!name || !/^[a-z0-9_]{1,50}$/.test(name)) {
  console.error('Usage: node packages/database/scripts/cut-migration.mjs <name>');
  process.exit(1);
}
const run = (args, env = process.env) => {
  const r = spawnSync(process.execPath, args, {
    cwd: pkgDir,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    console.error(r.stdout ?? '');
    process.exit(r.status ?? 1);
  }
  return r.stdout;
};
const prisma = path.join(pkgDir, 'node_modules', 'prisma', 'build', 'index.js');
const migrations = path.join(pkgDir, 'prisma', 'migrations');
const hasMigrations =
  fs.existsSync(migrations) && fs.readdirSync(migrations, { withFileTypes: true }).some((e) => e.isDirectory());

let diff;
let scratchUrl;
if (hasMigrations) {
  const out = run([path.join(pkgDir, 'scripts', 'test-db.mjs'), 'migration_scratch']);
  scratchUrl = out.trim().split(/\r?\n/).pop();
  diff = run(
    [prisma, 'migrate', 'diff', '--from-config-datasource', '--to-schema', path.join('prisma', 'schema'), '--script'],
    { ...process.env, DATABASE_URL: scratchUrl },
  );
} else {
  diff = run([prisma, 'migrate', 'diff', '--from-empty', '--to-schema', path.join('prisma', 'schema'), '--script']);
}

// Prisma marks nothing as destructive in a script, so look at the statements.
const nullable = /^--nullable=([a-z0-9_]+)\.([a-z0-9_]+)$/.exec(process.argv.find((a) => a.startsWith('--nullable=')) ?? '');
const approved = nullable && `ALTER TABLE "${nullable[1]}" ALTER COLUMN "${nullable[2]}" DROP NOT NULL`;
const bare = (q) => q.replace(/--.*$/gm, '').trim().replace(/;$/, '');
const enumArg = process.argv.find((a) => a.startsWith('--enum-values='))?.slice('--enum-values='.length);
const enumValues = (enumArg?.split(',') ?? []).map((entry) => {
  const m = /^([a-z0-9_]+)\.([A-Z0-9_]+)$/.exec(entry);
  if (!m) {
    console.error(`--enum-values: not <type>.<VALUE>: ${entry}`);
    process.exit(1);
  }
  return { type: m[1], value: m[2], statement: `ALTER TYPE "${m[1]}" ADD VALUE '${m[2]}'` };
});
const statements = diff.split(/;\s*\n/).map(bare);
const absent = enumValues.filter((e) => !statements.includes(e.statement));
if (absent.length > 0) {
  console.error(`Approved but not in the diff:\n${absent.map((e) => e.statement).join('\n')}`);
  process.exit(1);
}
const approvals = new Set([approved, ...enumValues.map((e) => e.statement)]);
const suspicious = diff
  .split(/;\s*\n/)
  .filter((q) => !approvals.has(bare(q)))
  .filter((q) => /\b(DROP|RENAME|TRUNCATE|DELETE|UPDATE)\b|ALTER COLUMN|ALTER TYPE/i.test(q.replace(/--.*$/gm, '').replace(/ON (DELETE|UPDATE)/g, '')));
if (suspicious.length > 0) {
  console.error(`Not purely additive, nothing written:\n${suspicious.join(';\n')}`);
  process.exit(2);
}

const domains = path.join(root, 'apps', 'api', 'src', 'domains');
const files = fs
  .readdirSync(domains)
  .sort()
  .flatMap((d) => {
    const dir = path.join(domains, d, 'sql');
    return fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => path.join(dir, f))
      : [];
  });
const parts = files.map((file) => {
  const rel = path.relative(root, file).replaceAll('\\', '/');
  return `-- ======== ${rel} (verbatim)\n${fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trimEnd()}\n`;
});

const sql = `${diff.trimEnd()}\n\n${parts.join('\n')}`;
/** Constraints, indexes and triggers of the public schema: <table>.<name> -> definition. */
async function definitions(client) {
  const { rows } = await client.query(`
    SELECT c.conrelid::regclass::text || '.' || c.conname AS key, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c WHERE c.connamespace = 'public'::regnamespace AND c.conrelid <> 0 AND c.contype <> 'n'
    UNION ALL
    SELECT i.indrelid::regclass::text || '.' || i.indexrelid::regclass::text, pg_get_indexdef(i.indexrelid)
      FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid
     WHERE t.relnamespace = 'public'::regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.contype IN ('p', 'u', 'x'))
    UNION ALL
    SELECT g.tgrelid::regclass::text || '.' || g.tgname, pg_get_triggerdef(g.oid)
      FROM pg_trigger g JOIN pg_class t ON t.oid = g.tgrelid
     WHERE t.relnamespace = 'public'::regnamespace AND NOT g.tgisinternal`);
  return new Map(rows.map((r) => [r.key, r.def]));
}

const dryRun = process.argv.includes('--dry-run');
if (dryRun) console.log(diff);
if (scratchUrl) {
  const { createRequire } = await import('node:module');
  const { Client } = createRequire(path.join(root, 'package.json'))('pg');
  const client = new Client({ connectionString: scratchUrl });
  await client.connect();
  try {
    for (const { type, value, statement } of enumValues) {
      const { rows } = await client.query(
        "SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND udt_name = $1",
        [type],
      );
      const names = [type, ...rows.map((r) => r.table_name)];
      const uses = sql
        .split(/;\s*\n/)
        .map(bare)
        .filter((q) => q !== statement && q.includes(`'${value}'`))
        .filter((q) => names.some((n) => new RegExp(`\\b${n}\\b`).test(q)));
      if (uses.length > 0) {
        console.error(`${type}.${value} is used in the migration that adds it, nothing written:\n${uses.join(';\n')}`);
        process.exit(3);
      }
    }
    const before = await definitions(client);
    // One multi-statement query is one transaction, as in `prisma migrate deploy`.
    await client.query(sql);
    // The domain files run again at every integration point, so they must be idempotent.
    await client.query(parts.join('\n'));
    const after = await definitions(client);
    const list = process.argv.find((a) => a.startsWith('--constraints='))?.slice('--constraints='.length);
    const allowed = new Set(list?.split(',') ?? []);
    const changed = [...before].filter(([key, def]) => after.get(key) !== def);
    for (const [key, def] of changed) console.log(`-- changed: ${key}\n--   was ${def}\n--   now ${after.get(key) ?? 'REMOVED'}`);
    const refusedKeys = changed.map(([key]) => key).filter((key) => !allowed.has(key));
    const unused = [...allowed].filter((key) => !changed.some(([k]) => k === key));
    if (refusedKeys.length > 0 || unused.length > 0) {
      console.error(`Nothing written. Changed without approval: ${refusedKeys.join(', ') || 'none'}. Approved but unchanged: ${unused.join(', ') || 'none'}.`);
      process.exit(4);
    }
  } finally {
    await client.end();
  }
  console.log('-- applies cleanly to a database built from the existing migrations');
}
const sqlOut = process.argv.find((a) => a.startsWith('--sql-out='))?.slice('--sql-out='.length);
if (sqlOut) fs.writeFileSync(sqlOut, sql);
if (dryRun) process.exit(0);

const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const dir = path.join(migrations, `${stamp}_${name}`);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'migration.sql'), sql);
const lock = path.join(migrations, 'migration_lock.toml');
if (!fs.existsSync(lock)) fs.writeFileSync(lock, 'provider = "postgresql"\n');
console.log(path.relative(root, path.join(dir, 'migration.sql')));
