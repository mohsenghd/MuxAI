// Cut a consolidated migration. ORION only; never edit a migration that has been applied.
// Usage: node packages/database/scripts/cut-migration.mjs <name> [--dry-run] [--nullable=<table>.<column>]
//   --nullable approves exactly one relaxation, DROP NOT NULL on that column, after ASTRA agreed.
//   --dry-run  write no migration; print the diff and prove that the result applies to a database
//              built from the existing migrations.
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
const suspicious = diff
  .split(/;\s*\n/)
  .filter((q) => q.replace(/--.*$/gm, '').trim().replace(/;$/, '') !== approved)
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
if (process.argv.includes('--dry-run')) {
  console.log(diff);
  if (scratchUrl) {
    const { createRequire } = await import('node:module');
    const { Client } = createRequire(path.join(root, 'package.json'))('pg');
    const client = new Client({ connectionString: scratchUrl });
    await client.connect();
    try {
      await client.query(sql);
      // The domain files run again at every integration point, so they must be idempotent.
      await client.query(parts.join('\n'));
    } finally {
      await client.end();
    }
    console.log('-- applies cleanly to a database built from the existing migrations');
  }
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const dir = path.join(migrations, `${stamp}_${name}`);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'migration.sql'), sql);
const lock = path.join(migrations, 'migration_lock.toml');
if (!fs.existsSync(lock)) fs.writeFileSync(lock, 'provider = "postgresql"\n');
console.log(path.relative(root, path.join(dir, 'migration.sql')));
