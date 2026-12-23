// Release gate: on an empty database, LIVE mode holds no demo or synthetic resource, neither after
// the application started nor after someone tried to seed it.
//   REDIS_KEY_PREFIX=atlas: pnpm --filter @muxai/api exec vitest run test/ops/live-mode-empty.test.ts
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { findRepoRoot, resetEnvCache } from '@muxai/config';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.ts';
import { runSeed } from '../../src/domains/ops/seed/run-seed.ts';
import { SyntheticCatalogService } from '../../src/domains/gateway/synthetic-catalog.service.ts';
import { ADAPTERS } from '../../src/domains/gateway/adapters.provider.ts';

const root = findRepoRoot();
const databaseName = `atlas_live_${process.pid}`;

let app: INestApplicationContext;
let db: pg.Client;

const node = (args: string[]) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
const count = async (sql: string): Promise<number> =>
  Number((await db.query(sql)).rows[0]?.n ?? -1);

beforeAll(async () => {
  const created = node([
    path.join(root, 'packages', 'database', 'scripts', 'test-db.mjs'),
    databaseName,
    '--push',
  ]);
  if (created.status !== 0)
    throw new Error(`test database could not be created: ${created.stderr}`);
  process.env.DATABASE_URL = created.stdout.trim().split('\n').at(-1) as string;
  process.env.REDIS_KEY_PREFIX = `atlas:live:${process.pid}:`;
  process.env.MUXAI_MODE = 'live';
  // Even with a supplier address configured.
  process.env.SYNTHETIC_SUPPLIER_URL = 'http://127.0.0.1:9';
  resetEnvCache();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = await moduleRef.init();
  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
}, 240_000);

afterAll(async () => {
  await db?.end();
  await app?.close();
  node([path.join(root, 'infra', 'local', 'services.mjs'), 'dropdb', `muxai_test_${databaseName}`]);
});

describe('live mode on an empty database', () => {
  it('refuses the seed and the synthetic catalog', async () => {
    await expect(
      runSeed(app, { credentialsFile: path.join(root, '.local', 'never-written.txt') }),
    ).rejects.toThrow(/MUXAI_MODE=demo/);
    await expect(app.get(SyntheticCatalogService, { strict: false }).ensure()).rejects.toThrow(
      /live mode/,
    );
  });

  it('has no demo or synthetic adapter', () => {
    const adapters = app.get<Map<string, unknown>>(ADAPTERS, { strict: false });
    expect(adapters.has('demo')).toBe(false);
    expect(adapters.has('synthetic_subscription')).toBe(false);
  });

  it('holds no demo or synthetic resource', async () => {
    expect(
      await count(
        `SELECT count(*) AS n FROM gateway_providers WHERE kind IN ('demo', 'synthetic_subscription')`,
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM ai_models WHERE demo OR id LIKE 'synthetic-%' OR id LIKE 'demo-%'`,
      ),
    ).toBe(0);
    expect(await count('SELECT count(*) AS n FROM users')).toBe(0);
    const tables = (
      await db.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND (table_name LIKE 'supply\\_%' OR table_name LIKE 'supplier%')`,
      )
    ).rows as { table_name: string }[];
    expect(tables.length).toBeGreaterThan(10);
    for (const { table_name: table } of tables) {
      // A settings row with defaults is not a resource.
      if (table.endsWith('_settings')) continue;
      expect(await count(`SELECT count(*) AS n FROM "${table}"`), table).toBe(0);
    }
  });
});
