// Cut a consolidated migration. ORION only; never edit a migration that has been applied.
// Usage: node packages/database/scripts/cut-migration.mjs <name>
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
if (hasMigrations) {
  const out = run([path.join(pkgDir, 'scripts', 'test-db.mjs'), 'migration_scratch']);
  const url = out.trim().split(/\r?\n/).pop();
  diff = run(
    [prisma, 'migrate', 'diff', '--from-config-datasource', '--to-schema', path.join('prisma', 'schema'), '--script'],
    { ...process.env, DATABASE_URL: url },
  );
} else {
  diff = run([prisma, 'migrate', 'diff', '--from-empty', '--to-schema', path.join('prisma', 'schema'), '--script']);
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

const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const dir = path.join(migrations, `${stamp}_${name}`);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'migration.sql'), `${diff.trimEnd()}\n\n${parts.join('\n')}`);
const lock = path.join(migrations, 'migration_lock.toml');
if (!fs.existsSync(lock)) fs.writeFileSync(lock, 'provider = "postgresql"\n');
console.log(path.relative(root, path.join(dir, 'migration.sql')));
