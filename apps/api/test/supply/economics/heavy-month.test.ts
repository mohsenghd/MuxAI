// A month with hundreds of thousands of requests takes longer to add up than a transaction may last
// (P2-11). Slow usage stands in for the many rows here, and a much shorter default for the 15 s:
// this shows which limit counts, not how long a real month takes. That was measured, see
// docs/SUBSCRIPTION_ACCOUNTING.md. `adversarial/month-close.test.ts` waits longer than the real one.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PrismaClient } from '@muxai/database';
import type { SupplyExpenseDto } from '@muxai/contracts';
import { AccountUsageService } from '../../../src/domains/supply/economics/account-usage.service.ts';
import { AllocationsService } from '../../../src/domains/supply/economics/allocations.service.ts';
import { call, expectReconciled, id, operator } from '../../billing/harness.ts';
import {
  addAccount,
  BASE,
  line,
  recordTerm,
  startSupplyHarness,
  termInput,
  type SupplyHarness,
} from './harness.ts';

const START = new Date('2024-03-01T00:00:00Z');
const DEFAULT_MS = 500;
let h: SupplyHarness;
let service: AllocationsService;
beforeAll(async () => {
  h = await startSupplyHarness();
  h.fakes.now = new Date('2024-04-01T02:00:00Z');
  service = h.app.get(AllocationsService);
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
  await h.close();
});

async function boughtMonth() {
  const account = addAccount(h);
  await recordTerm(h, termInput(account, [line('PURCHASE', '31')], 31, START));
  return account;
}
/** Runs `work` while adding up usage first waits for `delay`. */
async function withSlowUsage<T>(delay: () => Promise<unknown>, work: () => Promise<T>): Promise<T> {
  const usage = h.app.get(AccountUsageService);
  const lines = usage.lines.bind(usage);
  usage.lines = async (...args) => {
    await delay();
    return lines(...args);
  };
  try {
    return await work();
  } finally {
    usage.lines = lines;
  }
}
const closedCost = async (accountId: string) =>
  (
    await h.prisma.supplyRevenueAllocation.aggregate({
      where: { accountId },
      _sum: { allocatedCost: true },
    })
  )._sum.allocatedCost;

it('closes a month that takes longer than other transactions may last', async () => {
  const account = await boughtMonth();
  const sleep = () => new Promise((resolve) => setTimeout(resolve, 3 * DEFAULT_MS));
  // The application's client with a shorter default. Options of a call win, as always.
  const client = new Proxy(h.prisma, {
    get: (target, key) =>
      key === '$transaction'
        ? (work: never, options?: object) =>
            target.$transaction(work, { timeout: DEFAULT_MS, ...options })
        : (Reflect.get(target, key) as unknown),
  }) as PrismaClient;
  const usual = Reflect.get(service, 'prisma') as unknown;
  Object.assign(service, { prisma: { client } });
  try {
    await withSlowUsage(sleep, async () => {
      // Any other transaction of this length fails, so the delay is long enough to prove something.
      await expect(
        client.$transaction(async (tx) => {
          await sleep();
          await tx.supplyExpense.count();
        }),
      ).rejects.toMatchObject({ code: 'P2028' });
      expect(await service.close(account.id, START)).toBe(true);
    });
  } finally {
    Object.assign(service, { prisma: usual });
  }
  expect(await closedCost(account.id)).toBe(31_000_000_000n);
});

it('asks the operator to try again when an entry meets a month that is being closed', async () => {
  const account = await boughtMonth();
  const [purchase] = await h.prisma.supplyExpense.findMany({ where: { accountId: account.id } });
  let release = () => {};
  let started = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const inside = new Promise<void>((resolve) => (started = resolve));
  const body = {
    kind: 'OTHER_FEE',
    accountId: account.id,
    amount: '2',
    currency: 'USD',
    paidAt: '2024-03-20T00:00:00Z',
    recognition: 'IMMEDIATE',
    idempotencyKey: id('key'),
  };
  const enter = () => call<SupplyExpenseDto>(h, operator, 'POST', `${BASE}/expenses`, body);
  const rows = () => h.prisma.supplyExpense.count({ where: { accountId: account.id } });

  await withSlowUsage(
    () => (started(), held),
    async () => {
      const closing = service.close(account.id, START);
      await inside;
      try {
        const [entry, reversal, renewal] = await Promise.all([
          enter(),
          call(h, operator, 'POST', `${BASE}/expenses/${purchase!.id}/reverse`, {
            reason: 'recorded twice',
          }),
          recordTerm(h, termInput(account, [line('RENEWAL', '5')])).catch((e: unknown) => e),
        ]);
        for (const answer of [entry, reversal])
          expect(answer, answer.body).toMatchObject({ status: 409, code: 'SUPPLY_EXPENSES_BUSY' });
        expect(renewal).toMatchObject({ status: 409, code: 'SUPPLY_EXPENSES_BUSY' });
        expect(await rows()).toBe(1);
      } finally {
        release();
      }
      expect(await closing).toBe(true);
    },
  );

  // The same request once more. Its cost belongs to the next open month: this one is closed.
  expect((await enter()).status).toBeLessThan(300);
  expect(await rows()).toBe(2);
  expect(await closedCost(account.id)).toBe(31_000_000_000n);
  h.fakes.now = new Date('2024-05-01T02:00:00Z');
  expect(await service.close(account.id, new Date('2024-04-01T00:00:00Z'))).toBe(true);
  expect(await closedCost(account.id)).toBe(33_000_000_000n);
});

it('limits the wait for the book only, not for later locks of the caller', async () => {
  const account = addAccount(h);
  await h.prisma.$transaction(async (transaction) => {
    await transaction.$executeRaw`SELECT set_config('lock_timeout', '7s', true)`;
    await h.costs.recordTermExpenses(termInput(account, [line('PURCHASE', '1')], 31, START), {
      transaction,
    });
    expect(await transaction.$queryRaw`SHOW lock_timeout`).toEqual([{ lock_timeout: '7s' }]);
  });
});
