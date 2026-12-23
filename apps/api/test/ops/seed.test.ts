// The demo seed through the real services on real PostgreSQL. Creates its own fresh database
// (muxai_test_atlas_seed_<pid>) so the expected balances are exact and nothing shared is touched.
//   REDIS_KEY_PREFIX=atlas: pnpm --filter @muxai/api exec vitest run test/ops/seed.test.ts
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { findRepoRoot, resetEnvCache } from '@muxai/config';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_MODELS } from '@muxai/gateway';
import { AppModule } from '../../src/app.module.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { PasswordService } from '../../src/domains/identity/auth/password.service.ts';
import type { DemoCredentials } from '../../src/domains/ops/seed/credentials.ts';
import { runSeed, type SeedReport } from '../../src/domains/ops/seed/run-seed.ts';

const USD = 1_000_000_000n;
const root = findRepoRoot();
const workDir = mkdtempSync(path.join(os.tmpdir(), 'muxai-seed-'));
const credentialsFile = path.join(workDir, 'demo-credentials.txt');
const credentials = (): DemoCredentials => JSON.parse(readFileSync(credentialsFile, 'utf8')) as DemoCredentials;

let app: INestApplicationContext;
let db: pg.Client;
let first: SeedReport;

// Unique per run: two people running this suite at once must not drop each other's database.
const databaseName = `atlas_seed_${process.pid}`;

function dropDatabase(): void {
  const services = path.join(root, 'infra', 'local', 'services.mjs');
  spawnSync(process.execPath, [services, 'dropdb', `muxai_test_${databaseName}`], { cwd: root, encoding: 'utf8' });
}

function createDatabase(): string {
  const script = path.join(root, 'packages', 'database', 'scripts', 'test-db.mjs');
  const result = spawnSync(process.execPath, [script, databaseName, '--push'], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`test database could not be created: ${result.stderr}`);
  return result.stdout.trim().split('\n').at(-1) as string;
}

const query = async <T>(sql: string): Promise<T[]> => (await db.query(sql)).rows as T[];

/** Row count of every table plus every balance: what "nothing changed" means. */
async function snapshot() {
  const tables = await query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const [row] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM "${name}"`);
    counts[name] = row?.n ?? -1;
  }
  const balances = await query('SELECT workspace_id, available::text, reserved::text FROM wallet_balances ORDER BY 1');
  return { counts, balances };
}

const available = (report: SeedReport, id: string): bigint => {
  const value = report.workspaces.find((w) => w.id === id)?.availableUsd;
  if (value === undefined) throw new Error(`no workspace ${id} in the report`);
  return BigInt(value.replace('.', ''));
};

beforeAll(async () => {
  process.env.DATABASE_URL = createDatabase();
  process.env.REDIS_KEY_PREFIX = `atlas:seed:${process.pid}:`;
  process.env.MUXAI_MODE = 'demo';
  // Never another stack's synthetic supplier: seeding would replace its account secrets.
  process.env.SYNTHETIC_SUPPLIER_URL = 'http://127.0.0.1:9';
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
  dropDatabase();
  rmSync(workDir, { recursive: true, force: true });
});

describe('demo seed', () => {
  it('runs real gateway requests and leaves the ledger reconciled', () => {
    expect(first.requests).toEqual({ completed: 55, refused: 0, skipped: 0 });
    expect(first.warnings).toEqual([]);
    expect(first.reconciliationDifferences).toBe(0);
  });

  it('creates the intended balance states', () => {
    // 15 USD funded, less real usage.
    expect(available(first, 'ws_demo_funded')).toBeGreaterThan(14n * USD);
    expect(available(first, 'ws_demo_funded')).toBeLessThan(15n * USD);
    expect(available(first, 'ws_demo_low')).toBeGreaterThan(0n);
    expect(available(first, 'ws_demo_low')).toBeLessThan(USD / 20n);
    expect(available(first, 'ws_demo_empty')).toBe(0n);
    // 30 USD bought by the reseller, 5 of it passed on to its customer.
    expect(available(first, 'ws_demo_client')).toBe(5n * USD);
    expect(available(first, 'ws_demo_reseller')).toBeGreaterThan(24n * USD);
    expect(available(first, 'ws_demo_reseller')).toBeLessThan(25n * USD);
  });

  it('funds wallets only through approved payments, with one pending and one rejected', async () => {
    const payments = await query<{ reference: string; status: string; credit: string; tax_bps: number }>(
      'SELECT bank_reference AS reference, status::text, credit_amount::text AS credit, tax_bps FROM payments ORDER BY 1',
    );
    expect(payments.map((p) => [p.reference, p.status])).toEqual([
      ['DEMOEMPTY0001', 'SUBMITTED'],
      ['DEMOEMPTY0002', 'REJECTED'],
      ['DEMOFUNDED0001', 'APPROVED'],
      ['DEMOFUNDED0002', 'APPROVED'],
      ['DEMOLOW0001', 'APPROVED'],
      ['DEMORESELLER0001', 'APPROVED'],
      ['DEMOSUB0001', 'APPROVED'],
    ]);
    expect(payments.find((p) => p.reference === 'DEMOFUNDED0001')?.credit).toBe(String(10n * USD));
    expect(payments.every((p) => p.tax_bps === 1000)).toBe(true);
  });

  it('has a zero-sum ledger whose balances match every wallet', async () => {
    const [sum] = await query<{ total: string }>(
      `SELECT COALESCE(SUM(amount), 0)::text AS total FROM (
         SELECT amount FROM ledger_legs UNION ALL SELECT -amount FROM ledger_legs) m`,
    );
    expect(sum?.total).toBe('0');
    const mismatched = await query(
      `WITH movements AS (
         SELECT to_account_id AS account_id, amount FROM ledger_legs
         UNION ALL SELECT from_account_id, -amount FROM ledger_legs),
       derived AS (
         SELECT a.workspace_id,
                COALESCE(SUM(m.amount) FILTER (WHERE a.kind::text = 'WALLET_AVAILABLE'), 0) AS available,
                COALESCE(SUM(m.amount) FILTER (WHERE a.kind::text = 'WALLET_RESERVED'), 0) AS reserved
           FROM ledger_accounts a LEFT JOIN movements m ON m.account_id = a.id
          WHERE a.workspace_id IS NOT NULL GROUP BY a.workspace_id)
       SELECT * FROM derived d FULL OUTER JOIN wallet_balances w USING (workspace_id)
        WHERE COALESCE(d.available, 0) <> COALESCE(w.available, 0)
           OR COALESCE(d.reserved, 0) <> COALESCE(w.reserved, 0)`,
    );
    expect(mismatched).toEqual([]);
  });

  it('stores working passwords and one key per funded workspace', async () => {
    const file = credentials();
    const passwords = app.get(PasswordService, { strict: false });
    const users = await query<{ email: string; password_hash: string }>('SELECT email, password_hash FROM users');
    expect(users).toHaveLength(11);
    for (const user of users) {
      const password = file.users[user.email]?.password;
      expect(password, user.email).toEqual(expect.any(String));
      expect(await passwords.verify(user.password_hash, password as string)).toBe(true);
    }
    expect(new Set(Object.values(file.users).map((u) => u.password)).size).toBe(11);
    expect(Object.keys(file.apiKeys).sort()).toEqual(['ws_demo_funded', 'ws_demo_low', 'ws_demo_reseller']);
  });

  it('gives the seated member an active subscription that pays for their requests', async () => {
    const [seat] = await query<{ status: string; email: string; consumed: string; reserved: string }>(
      `SELECT s.status::text, u.email, m.consumed::text, m.reserved::text
         FROM subscription_seats t
         JOIN subscriptions s ON s.id = t.subscription_id
         JOIN users u ON u.id = t.user_id
         JOIN allowance_meters m ON m.seat_id = t.id`,
    );
    expect(seat).toMatchObject({ status: 'ACTIVE', email: 'member@funded.demo.muxai.test', reserved: '0' });
    expect(BigInt(seat?.consumed ?? '0')).toBeGreaterThan(0n);
    expect(BigInt(seat?.consumed ?? '0')).toBeLessThan(2n * USD);
  });

  it('sets the caps and the invoice parties', async () => {
    const budgets = await query<{ scope: string; limit: string | null }>(
      `SELECT scope::text, limit_amount::text AS limit FROM budgets
        WHERE workspace_id = 'ws_demo_funded' AND scope::text <> 'API_KEY' ORDER BY 1`,
    );
    expect(Object.fromEntries(budgets.map((b) => [b.scope, b.limit]))).toEqual({
      MEMBER: String(3n * USD),
      WORKSPACE: String(10n * USD),
    });
    const keyLimits = await query<{ workspace_id: string; limit: string }>(
      `SELECT workspace_id, spending_limit_nano::text AS limit FROM api_keys WHERE spending_limit_nano IS NOT NULL`,
    );
    expect(keyLimits).toEqual([{ workspace_id: 'ws_demo_funded', limit: String(2n * USD) }]);
    const [settings] = await query<{ seller: string; iban: string }>(
      'SELECT seller_legal_name AS seller, payee_iban AS iban FROM billing_settings',
    );
    expect(settings?.seller).toContain('DEMO');
    expect(settings?.iban).toBe('IR220000000000000000000001');
  });

  it('publishes a public price for every demo model', async () => {
    const pricing = app.get(PricingService, { strict: false });
    const ids = DEMO_MODELS.map((model) => model.id);
    const prices = await pricing.current({ scope: 'PUBLIC' }, ids);
    expect(prices.map((price) => price.modelId).sort()).toEqual([...ids].sort());
  });

  it('records embedding usage', async () => {
    const rows = await query<{ status: string }>(
      `SELECT status::text FROM gateway_requests WHERE id LIKE 'demo-seed-embed-%'`,
    );
    expect(rows.map((r) => r.status)).toEqual(Array(4).fill('COMPLETED'));
  });

  it('changes nothing when run again', async () => {
    const before = await snapshot();
    const fileBefore = readFileSync(credentialsFile, 'utf8');
    const second = await runSeed(app, { credentialsFile });
    expect(second.requests).toEqual({ completed: 0, refused: 0, skipped: 55 });
    expect(second.workspaces).toEqual(first.workspaces);
    expect(second.reconciliationDifferences).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(readFileSync(credentialsFile, 'utf8')).toBe(fileBefore);
  });

  it('replaces a key whose secret was lost, without touching money', async () => {
    const before = await snapshot();
    const file = credentials();
    const lost = file.apiKeys.ws_demo_low?.apiKeyId;
    delete file.apiKeys.ws_demo_low;
    writeFileSync(credentialsFile, JSON.stringify(file));
    await runSeed(app, { credentialsFile });
    expect(credentials().apiKeys.ws_demo_low?.apiKeyId).not.toBe(lost);
    const keys = await query<{ status: string }>(
      `SELECT status::text FROM api_keys WHERE workspace_id = 'ws_demo_low' ORDER BY status::text`,
    );
    expect(keys.map((k) => k.status)).toEqual(['ACTIVE', 'REVOKED']);
    expect((await snapshot()).balances).toEqual(before.balances);
  });

  it('refuses a credentials file that belongs to another database, changing nothing', async () => {
    const before = await snapshot();
    const foreign = path.join(workDir, 'foreign-credentials.txt');
    const file = credentials();
    file.apiKeys.ws_demo_funded = { apiKeyId: 'key_of_another_database', secret: 'not-a-real-secret' };
    writeFileSync(foreign, JSON.stringify(file));
    const content = readFileSync(foreign, 'utf8');
    await expect(runSeed(app, { credentialsFile: foreign })).rejects.toThrow(/do not exist in this database/);
    expect(readFileSync(foreign, 'utf8')).toBe(content);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses to run in live mode', async () => {
    const live = { get: () => ({ MUXAI_MODE: 'live' }) } as unknown as INestApplicationContext;
    await expect(runSeed(live, { credentialsFile })).rejects.toThrow(/MUXAI_MODE=demo/);
  });
});
