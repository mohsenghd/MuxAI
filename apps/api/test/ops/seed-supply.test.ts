// The supply part of the demo seed, against the SYNTHETIC supplier (a local fixture) and a fresh
// database of its own.
//   REDIS_KEY_PREFIX=atlas: pnpm --filter @muxai/api exec vitest run test/ops/seed-supply.test.ts
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { findRepoRoot, resetEnvCache } from '@muxai/config';
import { GATEWAY_CLIENT, type GatewayClient, type Principal } from '@muxai/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startSyntheticSupplier,
  type SyntheticSupplier,
} from '../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { AppModule } from '../../src/app.module.ts';
import { runSeed, type SeedReport } from '../../src/domains/ops/seed/run-seed.ts';
import { DEDICATED_WORKSPACE } from '../../src/domains/ops/seed/supply.ts';
import { CapacityInvariantsService } from '../../src/domains/supply/capacity/capacity-invariants.service.ts';
import { ProcurementReconciliationService } from '../../src/domains/supply/economics/procurement-reconciliation.service.ts';

const root = findRepoRoot();
const workDir = mkdtempSync(path.join(os.tmpdir(), 'muxai-seed-supply-'));
const credentialsFile = path.join(workDir, 'demo-credentials.txt');
const databaseName = `atlas_supply_${process.pid}`;

let app: INestApplicationContext;
let db: pg.Client;
let supplier: SyntheticSupplier;
let first: SeedReport;

function node(args: string[]) {
  return spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
}

const query = async <T>(sql: string): Promise<T[]> => (await db.query(sql)).rows as T[];

/** Row count of every table. */
async function counts(): Promise<Record<string, number>> {
  const tables = await query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const result: Record<string, number> = {};
  for (const { name } of tables) {
    const [row] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM "${name}"`);
    result[name] = row?.n ?? -1;
  }
  return result;
}

/** A real request through supply routing; returns the account that served it. */
async function chat(
  workspaceId: string,
  requestId: string,
  model = 'synthetic-chat-large',
): Promise<string> {
  const [member] = await query<{ user_id: string }>(
    `SELECT user_id FROM memberships WHERE workspace_id = '${workspaceId}' AND role = 'ADMIN' LIMIT 1`,
  );
  const principal: Principal = {
    kind: 'session',
    userId: member?.user_id ?? '',
    sessionId: 'seed-supply-test',
    workspaceId,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
  };
  const events = app
    .get<GatewayClient>(GATEWAY_CLIENT, { strict: false })
    .chat(
      { model, messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 50, stream: true },
      principal,
      { funding: 'wallet', requestId, surface: 'studio_chat' },
    );
  for await (const event of events) if (event.type === 'error') throw event.error;
  const [served] = await query<{ name: string }>(
    `SELECT a.display_name AS name FROM supply_capacity_reservations r
       JOIN supply_accounts a ON a.id = r.account_id WHERE r.request_id = '${requestId}'`,
  );
  return served?.name ?? '';
}

beforeAll(async () => {
  const created = node([
    path.join(root, 'packages', 'database', 'scripts', 'test-db.mjs'),
    databaseName,
    '--push',
  ]);
  if (created.status !== 0)
    throw new Error(`test database could not be created: ${created.stderr}`);
  process.env.DATABASE_URL = created.stdout.trim().split('\n').at(-1) as string;
  process.env.REDIS_KEY_PREFIX = `atlas:supply:${process.pid}:`;
  process.env.MUXAI_MODE = 'demo';
  supplier = await startSyntheticSupplier({ port: 0 });
  process.env.SYNTHETIC_SUPPLIER_URL = supplier.url;
  resetEnvCache();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = await moduleRef.init();
  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  first = await runSeed(app, { credentialsFile });
}, 240_000);

afterAll(async () => {
  await db?.end();
  await app?.close();
  await supplier?.close();
  node([path.join(root, 'infra', 'local', 'services.mjs'), 'dropdb', `muxai_test_${databaseName}`]);
  rmSync(workDir, { recursive: true, force: true });
});

describe('demo supply seed', () => {
  it('creates four routable synthetic accounts in a shared and a dedicated pool', async () => {
    expect(first.supply).toMatchObject({ status: 'ready', accounts: 4 });
    const accounts = await query<{ name: string; state: string; routing: boolean; pool: string }>(
      `SELECT a.display_name AS name, a.state::text, a.routing_enabled AS routing, p.name AS pool
         FROM supply_accounts a
         JOIN supply_pool_members m ON m.account_id = a.id
         JOIN supply_pools p ON p.id = m.pool_id ORDER BY 1`,
    );
    expect(accounts.map((a) => [a.state, a.routing])).toEqual(Array(4).fill(['ACTIVE', true]));
    expect(accounts.filter((a) => a.pool.includes('dedicated'))).toHaveLength(1);
    expect(accounts.every((a) => /synthetic/i.test(a.name))).toBe(true);
    const [profile] = await query<{ mode: string }>(
      `SELECT dedicated_mode::text AS mode FROM supply_workspace_profiles WHERE workspace_id = '${DEDICATED_WORKSPACE}'`,
    );
    expect(profile?.mode).toBe('DEDICATED_WITH_SHARED_FALLBACK');
  });

  it('books one purchase per account and reconciles', async () => {
    const after = await counts();
    expect(after.supply_terms).toBe(4);
    expect(after.supply_expenses).toBe(4);
    expect(after.supply_credentials).toBe(4);
    expect(
      await app.get(ProcurementReconciliationService, { strict: false }).findDifferences(),
    ).toEqual([]);
    expect(await app.get(CapacityInvariantsService, { strict: false }).check()).toEqual([]);
    expect(first.reconciliationDifferences).toBe(0);
  });

  it('adds nothing when run again, and registers the accounts with a restarted supplier', async () => {
    const before = await counts();
    const port = supplier.port;
    await supplier.close();
    supplier = await startSyntheticSupplier({ port });
    const second = await runSeed(app, { credentialsFile });
    expect(second.supply.status).toBe('ready');
    expect(await counts()).toEqual(before);
    // The restarted supplier knows the stored credentials again.
    expect(await chat('ws_demo_funded', 'seed-supply-test-shared')).toContain('shared');
    expect(await chat(DEDICATED_WORKSPACE, 'seed-supply-test-dedicated')).toContain('dedicated');
    // The planning rate passes the margin guard for the small model too.
    expect(
      await chat('ws_demo_funded', 'seed-supply-test-small', 'synthetic-chat-small'),
    ).toContain('shared');
    expect(await app.get(CapacityInvariantsService, { strict: false }).check()).toEqual([]);
  }, 60_000);
});
