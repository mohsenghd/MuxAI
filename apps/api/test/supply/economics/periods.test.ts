// Months are closed once; their lines and the unused capacity add up to the recognized cost, over
// generated terms, fees, credits, rates and usage, and with costs that arrive after a close.
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  supplyPeriodAllocationSchema,
  supplyReconciliationSchema,
  type SupplyPeriodAllocationDto,
} from '@muxai/contracts';
import { AllocationsService } from '../../../src/domains/supply/economics/allocations.service.ts';
import { CLOSE_PERIODS_JOB } from '../../../src/domains/supply/jobs/economics/economics-jobs.ts';
import {
  call,
  expectReconciled,
  id,
  operator,
  pricedModel,
  waitForBlockedBackends,
} from '../../billing/harness.ts';
import {
  addAccount,
  BASE,
  DAY,
  fixed,
  fundedWorkspace,
  line,
  read,
  recordTerm,
  serveOn,
  startSupplyHarness,
  termInput,
  uniform,
  type SupplyHarness,
} from './harness.ts';

let h: SupplyHarness;
beforeAll(async () => {
  h = await startSupplyHarness();
  h.fakes.now = new Date('2023-01-01T00:00:00Z');
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
  await h.close();
});

const nano = (usd: string) => BigInt(usd.replace('.', ''));
const allocation = async (accountId: string, period: string) =>
  supplyPeriodAllocationSchema.parse(
    await read<SupplyPeriodAllocationDto>(h, `/accounts/${accountId}/allocations?period=${period}`),
  );
const total = (dto: SupplyPeriodAllocationDto) =>
  dto.lines.reduce((sum, l) => sum + nano(l.allocatedCost), nano(dto.unusedCapacityCost));

/** Written again here, day by day, so that it does not share a defect with the code under test. */
async function recognizedBy(accountId: string, at: Date): Promise<bigint> {
  const rows = await h.prisma.supplyExpense.findMany({ where: { accountId } });
  let sum = 0n;
  const periods = new Map<string, bigint>();
  for (const row of rows) {
    if (row.kind === 'INCREMENTAL_USAGE') continue;
    if (row.recognition === 'IMMEDIATE') sum += row.paidAt < at ? row.amount : 0n;
    else {
      const key = `${String(row.servicePeriodStart?.getTime())}/${String(row.servicePeriodEnd?.getTime())}`;
      periods.set(key, (periods.get(key) ?? 0n) + row.amount);
    }
  }
  for (const [key, amount] of periods) {
    const [start = 0, end = 0] = key.split('/').map(Number);
    const days = (end - start) / DAY;
    let elapsed = 0;
    while (elapsed < days && start + (elapsed + 1) * DAY <= at.getTime()) elapsed += 1;
    sum += (amount * BigInt(elapsed)) / BigInt(days);
  }
  return sum;
}

it('adds up in every month and over all of them, for generated data', async () => {
  let seed = 20_270_101;
  const next = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  const accounts = Array.from({ length: 4 }, () => addAccount(h));
  const models = [await pricedModel(h), await pricedModel(h), await pricedModel(h)];
  const customers = [await fundedWorkspace(h, 500_000), await fundedWorkspace(h, 500_000)];
  const months = ['2023-01', '2023-02', '2023-03', '2023-04'];
  const amount = () => `${String(next(300) + 1)}.${String(next(1_000_000_000)).padStart(9, '0')}`;

  for (const month of months) {
    const start = new Date(`${month}-01T00:00:00Z`);
    for (const [index, account] of accounts.entries()) {
      h.fakes.now = new Date(start.getTime() + (index + 1) * 3_600_000);
      const paidAt = h.fakes.now.toISOString();
      // The last account is bought in March for a term that began in January.
      const late = index === 3;
      if (!late || month === '2023-03') {
        const begin = late
          ? new Date('2023-01-10T00:00:00Z')
          : new Date(start.getTime() + next(9) * DAY);
        const lines = [line('PURCHASE', amount(), { paidAt }), line('PROCUREMENT_TAX', amount())];
        if (next(2) === 0)
          lines.push(line('VERIFICATION', amount(), { paidAt, recognition: 'IMMEDIATE' }));
        if (next(3) === 0) lines.push(line('SUPPLIER_CREDIT', `-${amount()}`, { paidAt }));
        await recordTerm(h, termInput(account, lines, 20 + next(60), begin));
      }
      for (let i = next(6); i > 0; i -= 1) {
        h.fakes.now = new Date(start.getTime() + 5 * DAY + next(20 * 86_400) * 1000);
        await serveOn(h, {
          ws: customers[next(2)]!,
          model: models[next(3)]!,
          usdCents: next(400) + 1,
          attempts: [
            fixed(account.id, {
              planningUnitCosts: next(4) === 0 ? null : uniform(BigInt(next(2_000_000_000))),
            }),
          ],
        });
      }
    }
    // Before the close: the same month, provisionally.
    h.fakes.now = new Date(start.getTime() + 27 * DAY);
    const open = await allocation(accounts[0]!.id, month);
    expect(open).toMatchObject({ state: 'PROVISIONAL', closedAt: null });
    expect(total(open)).toBe(nano(open.recognizedExpense));

    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    h.fakes.now = new Date(end.getTime() + 60_000);
    await h.runJob(CLOSE_PERIODS_JOB);
    expect((await allocation(accounts[0]!.id, month)).state).toBe('PROVISIONAL'); // still in the grace
    h.fakes.now = new Date(end.getTime() + 3_600_000);
    await h.runJob(CLOSE_PERIODS_JOB);
  }

  const now = h.fakes.now!;
  let used = 0;
  for (const account of accounts) {
    let sum = 0n;
    for (const month of months) {
      const closed = await allocation(account.id, month);
      if (closed.state === 'PROVISIONAL') {
        // Nothing was known of the last account when these months ended.
        expect(account).toBe(accounts[3]);
        continue;
      }
      expect(total(closed), `${account.id} ${month}`).toBe(nano(closed.recognizedExpense));
      sum += total(closed);
      used += closed.lines.filter((l) => nano(l.allocatedCost) > 0n).length;
    }
    expect(sum).toBe(await recognizedBy(account.id, new Date('2023-05-01T00:00:00Z')));
    const open = await allocation(account.id, '2023-05');
    expect(sum + total(open)).toBe(await recognizedBy(account.id, new Date(now.getTime() + 1)));
  }
  expect(used).toBeGreaterThan(10);

  // Running the job again changes nothing.
  const rows = () => h.prisma.supplyRevenueAllocation.findMany({ orderBy: { id: 'asc' } });
  const before = await rows();
  await h.runJob(CLOSE_PERIODS_JOB);
  expect(await rows()).toEqual(before);
});

it('puts a cost that arrives after the close into the next open month', async () => {
  h.fakes.now = new Date('2023-05-10T00:00:00Z');
  const account = addAccount(h);
  const input = termInput(account, [line('PURCHASE', '62')], 62, new Date('2023-05-01T00:00:00Z'));
  await recordTerm(h, input);
  h.fakes.now = new Date('2023-06-02T00:00:00Z');
  await h.runJob(CLOSE_PERIODS_JOB);
  const may = await allocation(account.id, '2023-05');
  expect(may).toMatchObject({ state: 'CLOSED', recognizedExpense: '31.000000000', lines: [] });

  // $6.20 of tax, billed late, of which $3.10 belongs to May.
  h.fakes.now = new Date('2023-06-15T00:00:00Z');
  const body = {
    kind: 'PROCUREMENT_TAX',
    amount: '6.2',
    currency: 'USD',
    paidAt: '2023-06-14T00:00:00.000Z',
    accountId: account.id,
    termId: input.termId,
    recognition: 'STRAIGHT_LINE',
    idempotencyKey: id('tax'),
  };
  expect((await call(h, operator, 'POST', `${BASE}/expenses`, body)).status).toBe(201);
  expect(await allocation(account.id, '2023-05')).toEqual(may);
  // Until June is closed, the figures by date carry this much more than the stored months.
  const late = async () => {
    const check = supplyReconciliationSchema.parse(await read(h, '/economics/reconciliation'));
    expect(check).toMatchObject({ ok: true, differences: [] });
    return check.lateCosts?.filter((cost) => cost.accountId === account.id);
  };
  expect(await late()).toEqual([
    { accountId: account.id, closedUntil: '2023-06-01T00:00:00.000Z', amount: '3.100000000' },
  ]);
  h.fakes.now = new Date('2023-07-05T00:00:00Z');
  await h.runJob(CLOSE_PERIODS_JOB);
  expect(await allocation(account.id, '2023-06')).toMatchObject({
    state: 'CLOSED',
    recognizedExpense: '36.100000000', // 30 days of $68.20 / 62, plus the $3.10 of May
  });
  expect((await allocation(account.id, '2023-07')).recognizedExpense).toBe('1.100000000');
  expect(await late()).toEqual([]);
});

it('closes a month once when two workers do it at the same time', async () => {
  h.fakes.now = new Date('2023-07-05T00:00:00Z');
  const account = addAccount(h);
  const start = new Date('2023-06-01T00:00:00Z');
  await recordTerm(h, termInput(account, [line('PURCHASE', '30')], 30, start));
  const service = h.app.get(AllocationsService);
  let results: Promise<boolean[]> | undefined;
  await h.observer.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`supply.expenses:${account.id}`}, 0))`;
    results = Promise.all([service.close(account.id, start), service.close(account.id, start)]);
    await waitForBlockedBackends(h, 2);
  });
  expect((await results)?.sort()).toEqual([false, true]);
  const where = { accountId: account.id };
  expect(await h.prisma.supplyRevenueAllocation.count({ where })).toBe(1);
});

it('splits by planning value when the unit cannot be measured, and refuses a future month', async () => {
  h.fakes.now = new Date('2023-07-05T00:00:00Z');
  const account = addAccount(h);
  const input = termInput(account, [line('PURCHASE', '31')], 31, new Date('2023-07-01T00:00:00Z'));
  await recordTerm(h, input);
  const [first, second] = [await pricedModel(h), await pricedModel(h)];
  const costs = { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' };
  const rate = await call(h, operator, 'POST', `${BASE}/cost-rates`, {
    accountId: account.id,
    termId: input.termId,
    allowance: '500',
    allowanceUnit: 'CREDITS',
    targetUtilizationBps: 10_000,
    allModels: false,
    models: [
      { modelId: first, unitCosts: costs },
      { modelId: second, unitCosts: { ...costs, output: '3' } },
    ],
  });
  expect(rate.status, rate.body).toBe(201);
  const ws = await fundedWorkspace(h, 10_000);
  for (const [model, output] of [
    [first, 1_000_000_000n],
    [second, 3_000_000_000n],
  ] as const) {
    const planningUnitCosts = uniform(output);
    const attempts = [fixed(account.id, { planningUnitCosts })];
    await serveOn(h, { ws, model, usdCents: 100, attempts });
  }
  const july = await allocation(account.id, '2023-07');
  // Four days recognized, one part to three.
  expect(july).toMatchObject({ unit: 'PLANNING_VALUE', recognizedExpense: '4.000000000' });
  expect(new Map(july.lines.map((l) => [l.modelId, l.allocatedCost]))).toEqual(
    new Map([
      [first, '1.000000000'],
      [second, '3.000000000'],
    ]),
  );
  expect(july.unusedCapacityCost).toBe('0.000000000');
  const future = `${BASE}/accounts/${account.id}/allocations?period=2023-08`;
  expect((await call(h, operator, 'GET', future)).status).toBe(400);
});
