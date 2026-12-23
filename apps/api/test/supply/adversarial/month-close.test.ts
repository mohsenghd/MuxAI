// Closing months after a long stop: several workers, a connection that dies in the middle, a run
// that is still busy when the queue starts it again. Every month is closed once, none is left out,
// and all of them together carry exactly the recognized cost.
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { fixedExpenseBefore } from '@muxai/billing';
import { AccountUsageService } from '../../../src/domains/supply/economics/account-usage.service.ts';
import { AllocationsService } from '../../../src/domains/supply/economics/allocations.service.ts';
import { pricedModel } from '../../billing/harness.ts';
import {
  addAccount,
  DAY,
  fixed,
  fundedWorkspace,
  line,
  recordTerm,
  serveOn,
  startSupplyHarness,
  termInput,
  type SupplyHarness,
} from '../economics/harness.ts';
import { Gate } from './overlap.ts';

const START = new Date('2021-01-01T00:00:00Z');
const MONTHS = 9;
const NOW = new Date('2021-10-01T02:00:00Z');

let h: SupplyHarness;
let gate: Gate;
let service: AllocationsService;
let accounts: string[];
beforeAll(async () => {
  h = await startSupplyHarness();
  gate = await Gate.open(process.env.DATABASE_URL!);
  service = h.app.get(AllocationsService);
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await gate.close();
  await h.close();
});

/** Terms of nine months, bought by five accounts, with usage in some of the months. */
beforeEach(async () => {
  accounts = [];
  h.fakes.now = START;
  const model = await pricedModel(h);
  const ws = await fundedWorkspace(h, 10_000);
  for (let i = 0; i < 5; i += 1) {
    h.fakes.now = START;
    const account = addAccount(h);
    accounts.push(account.id);
    const lines = [
      line('PURCHASE', `${100 + i}.123456789`),
      line('PROCUREMENT_TAX', '7.777777777'),
    ];
    await recordTerm(h, termInput(account, lines, 273, START));
    for (let month = 0; month < MONTHS; month += 2 + (i % 2)) {
      h.fakes.now = new Date(START.getTime() + (month * 30 + 10) * DAY);
      await serveOn(h, { ws, model, usdCents: 7, attempts: [fixed(account.id)] });
    }
  }
  h.fakes.now = NOW;
});

async function expectEveryMonthOnce() {
  for (const accountId of accounts) {
    const rows = await h.prisma.supplyRevenueAllocation.findMany({
      where: { accountId },
      orderBy: { periodStart: 'asc' },
    });
    const markers = rows.filter((row) => row.line === 'UNUSED');
    expect(markers.map((row) => row.periodStart.toISOString().slice(0, 7))).toEqual(
      Array.from({ length: MONTHS }, (_, i) => `2021-0${i + 1}`),
    );
    const expenses = await h.prisma.supplyExpense.findMany({ where: { accountId } });
    const recognized = fixedExpenseBefore(expenses, new Date('2021-10-01T00:00:00Z'));
    expect(rows.reduce((sum, row) => sum + row.allocatedCost, 0n)).toBe(recognized);
    const revenue = await h.prisma.usageRecord.aggregate({
      where: { attempts: { some: { supplyAccountId: accountId } } },
      _sum: { chargedPaid: true },
    });
    expect(rows.reduce((sum, row) => sum + row.attributedRevenue, 0n)).toBe(
      revenue._sum.chargedPaid,
    );
  }
}
const inserting = (accountId: string, month: string): [string, string, string] => [
  'supply_revenue_allocations',
  'INSERT',
  `NEW.account_id = '${accountId}' AND NEW.line::text = 'UNUSED'
    AND NEW.period_start = timestamptz '2021-${month}-01T00:00:00Z'`,
];

it('four runs at the same time close every month once', async () => {
  const results = await Promise.all(Array.from({ length: 4 }, () => service.closeDue()));
  expect(results.flatMap(({ failed }) => failed)).toEqual([]);
  expect(results.reduce((sum, { closed }) => sum + closed, 0)).toBeGreaterThanOrEqual(5 * MONTHS);
  await expectEveryMonthOnce();
  expect(await service.closeDue()).toEqual({ closed: 0, failed: [] });
});

it('a run that is started again while the first is still busy neither repeats nor skips', async () => {
  const { waited, answers } = await gate.overlap(
    inserting(accounts[2]!, '04'),
    () => service.closeDue(),
    () => service.closeDue(),
  );
  expect(waited).toBe(true);
  expect(answers.map(({ failed }) => failed)).toEqual([[], []]);
  await expectEveryMonthOnce();
});

it('a run whose connection dies in the middle of a month is finished by the next one', async () => {
  const { answers } = await gate.overlap(
    inserting(accounts[1]!, '06'),
    () => service.closeDue(),
    // What is left of a killed process: its session ends, and so does its transaction.
    () => h.observer.$queryRaw`
      SELECT pg_terminate_backend(l.pid) FROM pg_locks l
       WHERE NOT l.granted AND l.locktype = 'advisory' AND l.objid = ${Gate.KEY}
         AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  );
  expect(answers[0].failed).toEqual([accounts[1]]);
  const months = await h.prisma.supplyRevenueAllocation.count({
    where: { accountId: accounts[1]!, line: 'UNUSED' },
  });
  expect(months).toBe(5);
  expect((await service.closeDue()).failed).toEqual([]);
  await expectEveryMonthOnce();
});

it('a month whose usage takes longer to add up than a transaction may last is closed all the same', async () => {
  const [id] = accounts as [string];
  const usage = h.app.get(AccountUsageService);
  const lines = usage.lines.bind(usage);
  // An account with 200,000 requests in its month needs this long.
  usage.lines = async (db, ids, from, to) => {
    if (ids?.includes(id) && from.getTime() === START.getTime())
      await db.$queryRaw`SELECT 1 AS done FROM pg_sleep(16)`;
    return lines(db, ids, from, to);
  };
  try {
    expect((await service.closeDue()).failed).toEqual([]);
  } finally {
    usage.lines = lines;
  }
  await expectEveryMonthOnce();
}, 60_000);
