// Closing a wallet inside somebody else's transaction, with every domain real.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BILLING_PORT, type BillingPort, type WorkspaceCredit } from '@muxai/contracts';
import { createPrismaClient, type PrismaClient } from '@muxai/database';
import { CreditService } from '../../../src/domains/billing/ledger/credit.service.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { startTestApp, type TestApp } from '../../identity/helpers.ts';
import { USD } from '../harness.ts';

let t: TestApp;
let billing: BillingPort;
/** The caller, and an onlooker with a pool of its own. */
let observer: PrismaClient;
let ws: string;
const REFUSED = { code: 'WORKSPACE_SUSPENDED', details: { deleted: true } };

beforeAll(async () => {
  t = await startTestApp();
  billing = t.app.get<BillingPort>(BILLING_PORT);
  observer = createPrismaClient({ connectionString: t.env.DATABASE_URL, max: 3 });
});
beforeEach(async () => {
  ws = (await t.identity.ensureWorkspace({ name: `Closing ${randomUUID()}` })).id;
});
afterAll(async () => {
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
  await observer.$disconnect();
  await t.app.close();
});

const fund = () =>
  t.app
    .get(CreditService)
    .grant(null, { workspaceId: ws, kind: 'PROMO', amount: USD, idempotencyKey: randomUUID() });
/** What the deletion does: lock the workspace row, close the wallet, then work on. */
const closeAsCaller = (after: () => Promise<void> = async () => undefined) =>
  observer.$transaction(
    async (tx): Promise<WorkspaceCredit> => {
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${ws} FOR UPDATE`;
      const left = await billing.closeWallet(ws, { transaction: tx });
      await after();
      return left;
    },
    { timeout: 20_000 },
  );
const wallet = () => t.db.walletBalance.findUnique({ where: { workspaceId: ws } });
const audits = () =>
  t.db.auditLogEntry.count({ where: { workspaceId: ws, action: 'wallet.closed' } });
async function untilBlocked(): Promise<void> {
  for (let i = 0; i < 1_000; i += 1) {
    const [row] = await t.db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('nothing is waiting for a lock');
}

describe('closeWallet', () => {
  it.each(['with credit', 'without a wallet'])('refuses funding that waited: %s', async (kind) => {
    if (kind === 'with credit') await fund();
    const before = kind === 'with credit' ? USD : 0n;
    let late: Promise<unknown> = Promise.resolve();
    const left = await closeAsCaller(async () => {
      late = fund().catch((error: unknown) => error);
      await untilBlocked();
    });
    expect(left).toEqual({ available: before, reserved: 0n });
    expect(await late).toMatchObject(REFUSED);
    expect(await wallet()).toMatchObject({ available: before, closedAt: expect.any(Date) });
  });

  it('counts funding that was already under way', async () => {
    await fund();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked = (): void => undefined;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    // Stands for any funding transaction that holds the wallet lock.
    const blocker = t.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM wallet_balances WHERE workspace_id = ${ws} FOR UPDATE`;
        locked();
        await gate;
      },
      { timeout: 20_000 },
    );
    await holding;
    const funding = fund(); // first in the queue for the lock
    await untilBlocked();
    const closing = closeAsCaller();
    release();
    await blocker;
    const [, left] = await Promise.all([funding.catch(() => null), closing]);
    expect(left.available).toBe((await wallet())?.available);
  });

  it('never leaves unreported credit when many fundings race it', async () => {
    const outcomes: boolean[] = [];
    for (let round = 0; round < 10; round += 1) {
      ws = (await t.identity.ensureWorkspace({ name: `Race ${randomUUID()}` })).id;
      const fundings = Array.from({ length: 4 }, () =>
        fund().then(
          () => true,
          (error: unknown) => {
            expect(error).toMatchObject(REFUSED);
            return false;
          },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, round * 3));
      const [left, ...landed] = await Promise.all([closeAsCaller(), ...fundings]);
      const credited = BigInt(landed.filter(Boolean).length) * USD;
      expect(left).toEqual({ available: credited, reserved: 0n });
      expect((await wallet())?.available).toBe(credited);
      outcomes.push(...landed);
    }
    // The delays above must have produced both orders, or this test proves nothing.
    expect(new Set(outcomes)).toEqual(new Set([true, false]));
  });

  it('stays open, without an audit entry, when the caller rolls back', async () => {
    await fund();
    await expect(closeAsCaller(() => Promise.reject(new Error('caller failed')))).rejects.toThrow(
      'caller failed',
    );
    expect((await wallet())?.closedAt).toBeNull();
    expect(await audits()).toBe(0);
    await fund();
    expect((await wallet())?.available).toBe(2n * USD);
  });

  it('returns the same credit again and records the closing once', async () => {
    await fund();
    const first = await closeAsCaller();
    expect(await closeAsCaller()).toEqual(first);
    const closedAt = (await wallet())?.closedAt;
    expect(await audits()).toBe(1);
    expect((await wallet())?.closedAt).toEqual(closedAt);
  });
});
