// Create (or recreate) a private test database and bring it to the current schema.
// Usage: node packages/database/scripts/test-db.mjs <name> [--push] [--keep]
//   <name>  -> database muxai_test_<name> (engineers use their own name)
//   --push  -> `prisma db push` from the schema files instead of `prisma migrate deploy`
//              and then apply every apps/api/src/domains/*/sql/*.sql file in name order.
//              Use this until ORION has cut a migration that contains your tables: put the
//              triggers / CHECK constraints Prisma cannot express in your domain's sql/ folder
//              (idempotent SQL); ORION copies them verbatim into the migration.
//   --keep  -> do not drop an existing database first
// Prints the DATABASE_URL to use (stdout, last line).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(pkgDir, '..', '..');
const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith('--'));
if (!name || !/^[a-z0-9_]{1,30}$/.test(name)) {
  console.error('Usage: node packages/database/scripts/test-db.mjs <name> [--push] [--keep]');
  process.exit(1);
}
const db = `muxai_test_${name}`;
const services = path.join(root, 'infra', 'local', 'services.mjs');
const run = (cmd, cmdArgs, opts = {}) => {
  const r = spawnSync(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...opts });
  if (r.status !== 0) { console.error(r.stdout ?? ''); process.exit(r.status ?? 1); }
  return r.stdout ?? '';
};

if (!args.includes('--keep')) run(process.execPath, [services, 'dropdb', db]);
run(process.execPath, [services, 'createdb', db]);

const env = Object.fromEntries(
  fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const url = env.DATABASE_URL.replace(/\/[^/?]+(\?.*)?$/, `/${db}$1`);
const prismaArgs = args.includes('--push') ? ['db', 'push'] : ['migrate', 'deploy'];
const prismaBin = path.join(pkgDir, 'node_modules', 'prisma', 'build', 'index.js');
run(process.execPath, [prismaBin, ...prismaArgs], { cwd: pkgDir, env: { ...process.env, DATABASE_URL: url } });
if (args.includes('--push')) {
  const domains = path.join(root, 'apps', 'api', 'src', 'domains');
  const files = fs.readdirSync(domains).flatMap((d) => {
    const dir = path.join(domains, d, 'sql');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => path.join(dir, f)) : [];
  });
  if (files.length > 0) {
    const { createRequire } = await import('node:module');
    const { Client } = createRequire(path.join(root, 'package.json'))('pg');
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      for (const file of files) {
        await client.query(fs.readFileSync(file, 'utf8'));
        console.error(`applied ${path.relative(root, file)}`);
      }
    } finally {
      await client.end();
    }
  }
}
console.log(url);
