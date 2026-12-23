// A rate version belongs to a term, and what a term did to the rates is told without holding a
// connection or the book of the account (D21 to D24).
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  EVENT_BUS,
  SUPPLY_COST_PORT,
  type DomainEvent,
  type EventBus,
  type SupplyCostPort,
  type SupplyCostRateDto,
} from '@muxai/contracts';
import { PrismaService } from '../../../src/common/prisma.service.ts';
import { TermRatesService } from '../../../src/domains/supply/economics/term-rates.service.ts';
import { startTestApp } from '../../identity/helpers.ts';
import { at, MODEL, World, type Customer } from '../adversarial/world.ts';

let w: World;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterEach(async () => {
  w.t.clock.reset();
  await w.control.clock({ reset: true });
  await w.retireAll();
});
afterAll(async () => {
  await w.stop();
});

const HOUR = 3_600_000;
const ending = async () => (await w.supply(customer, 1, { termEndsAt: at(1 / 24) })).accounts[0]!;
const term = (id: string, startsAt: string, endsAt: string, price: string) =>
  w.ok<{ id: string }>('POST', `/accounts/${id}/terms`, {
    startsAt,
    endsAt,
    purchasedAt: at(-1),
    currency: 'USD',
    price,
  });
const publish = (accountId: string, termId: string, allowance: string, extra: object = {}) =>
  w.raw('POST', '/cost-rates', {
    accountId,
    termId,
    allowance,
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    ...extra,
  });
const inForce = async (id: string) =>
  (await w.ok<SupplyCostRateDto[]>('GET', `/cost-rates?accountId=${id}&current=true`)).map(
    (rate) => rate.inputs.allowance,
  );
const versions = async (accountId: string, termId: string) =>
  (await w.t.db.supplyCostRate.findMany({ where: { accountId, termId } })).map(
    ({ landedCost, validFrom }) => [landedCost, validFrom.toISOString()],
  );

it('a rate for a term to come counts from its first moment, and one for the running term until then', async () => {
  const id = await ending();
  const running = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
  const start = running.endsAt.toISOString();
  const next = await term(id, start, at(30), '10');

  const early = await publish(id, next.id, '500000000', { validFrom: at(1 / 48) });
  expect([early.statusCode, early.json()]).toMatchObject([
    400,
    { error: { details: { field: 'validFrom', termStartsAt: start } } },
  ]);
  const correct = await publish(id, next.id, '500000000');
  expect(correct.statusCode, correct.body).toBe(201);
  expect(correct.json<{ data: SupplyCostRateDto[] }>().data).toMatchObject([
    { validFrom: start, current: false },
  ]);
  expect((await publish(id, running.id, '900000000')).statusCode).toBe(201);
  expect(await inForce(id)).toEqual(['900000000']);
  await w.advance(HOUR + 1_000);
  expect(await inForce(id)).toEqual(['500000000']);
});

it('a term in a gap gives the next one its own version, once, and leaves an own one alone', async () => {
  const id = await ending();
  const [gap, second, third] = [at(1 / 24), at(5), at(10)];
  const same = await term(id, second, third, '20');
  const dearer = await term(id, third, at(20), '30');
  expect(await versions(id, same.id)).toEqual([]);
  await term(id, gap, at(2), '1');
  await term(id, at(2), at(3), '2'); // a second one before the same term
  expect(await versions(id, same.id)).toEqual([[20_000_000_000n, second]]);
  expect(await versions(id, dearer.id)).toEqual([[30_000_000_000n, third]]);
});

it('a rate by hand gives a dearer later term its own version and tells it, once', async () => {
  const id = await ending();
  const [start, end] = [at(1 / 24), at(5)];
  const running = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
  const next = await term(id, start, end, '20'); // the same cost, so no version
  await w.ok('POST', '/expenses', {
    accountId: id,
    termId: next.id,
    kind: 'OTHER_FEE',
    amount: '30',
    currency: 'USD',
    paidAt: at(-1),
    recognition: 'STRAIGHT_LINE',
    idempotencyKey: randomUUID(),
  });
  const publishEvent = vi.spyOn(w.t.app.get<EventBus>(EVENT_BUS), 'publish');
  for (let i = 0; i < 2; i += 1)
    expect((await publish(id, running.id, '900000000')).statusCode).toBe(201);
  await w.t.app.get(TermRatesService).announced();
  const told = publishEvent.mock.calls.flatMap(([event]) =>
    event.type === 'supply.rates_after_term' ? [[event.termId, event.outcome]] : [],
  );
  publishEvent.mockRestore();
  expect(await versions(id, next.id)).toEqual([[50_000_000_000n, start]]);
  expect(told).toEqual([[next.id, 'REPUBLISHED']]);
});

it('a rate cannot start inside another term that has a cost, but inside a free one', async () => {
  const id = await ending();
  const over = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
  const [start, end] = [at(1 / 24), at(1 / 12)];
  const free = await term(id, start, end, '0');
  const paid = await term(id, end, at(9), '40');
  const refused = async (field: string, extra: object = {}) => {
    const res = await publish(id, over.id, '900000000', extra);
    expect([res.statusCode, res.json()]).toMatchObject([
      400,
      {
        error: { code: 'VALIDATION_ERROR', details: { field, termId: paid.id, termStartsAt: end } },
      },
    ]);
  };
  await refused('validFrom', { validFrom: at(7) });
  await w.advance(HOUR + 1_000);
  expect((await publish(id, over.id, '900000000')).statusCode).toBe(201);
  expect(await inForce(id)).toEqual(['900000000']);
  expect(await versions(id, free.id)).toHaveLength(1); // that it has no rate, still on record
  await w.advance(HOUR);
  await refused('termId');
});

/** Another connection waits for the book of the account; it has it as soon as the caller is done. */
async function nextInLine(accountId: string) {
  const db = new Client({ connectionString: w.t.env.DATABASE_URL });
  await db.connect();
  const key = `supply.expenses:${accountId}`;
  const { rows } = await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  const locked = db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
  await vi.waitFor(async () => {
    const waiting = await w.t.db.$queryRaw<unknown[]>`
      SELECT 1 FROM pg_locks WHERE pid = ${rows[0]!.pid} AND NOT granted`;
    expect(waiting).toHaveLength(1);
  }, 5_000);
  return { locked, close: () => db.end() };
}
const input = (accountId: string, agreementId: string, start: Date) => {
  const termId = randomUUID();
  return {
    accountId,
    agreementId,
    termId,
    servicePeriodStart: start.toISOString(),
    servicePeriodEnd: new Date(start.getTime() + 30 * 24 * HOUR).toISOString(),
    lines: [
      {
        kind: 'RENEWAL' as const,
        originalAmount: '2000000',
        currency: 'USD',
        rateToUsd: null,
        paidAt: at(-1),
        recognition: 'STRAIGHT_LINE' as const,
        idempotencyKey: `term:${termId}:RENEWAL`,
      },
    ],
    recordedByUserId: 'operator',
  };
};

it('is told while the book is held by the close of a month, on a pool of one connection', async () => {
  const id = await ending();
  const account = await w.t.db.supplyAccount.findUniqueOrThrow({ where: { id } });
  const { endsAt } = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
  const single = await startTestApp({
    env: { SYNTHETIC_SUPPLIER_URL: w.supplier.url },
    singleConnection: true,
  });
  const events: DomainEvent[] = [];
  const bus = single.app.get<EventBus>(EVENT_BUS);
  vi.spyOn(bus, 'publish').mockImplementation((event) => void events.push(event));
  const costs = single.app.get<SupplyCostPort>(SUPPLY_COST_PORT, { strict: false });
  const pool = single.app.get(PrismaService).client;
  let line: Awaited<ReturnType<typeof nextInLine>> | undefined;
  try {
    const renewal = input(id, account.agreementId, endsAt);
    await pool.$transaction(async (transaction) => {
      await costs.recordTermExpenses(renewal, { transaction });
      line = await nextInLine(id);
      expect(events).toEqual([]);
    });
    // The other one keeps the book until the end of this test: no wait for it is long enough.
    await line!.locked;
    await vi.waitFor(() => {
      expect(events).toMatchObject([
        { type: 'supply.rates_after_term', termId: renewal.termId, outcome: 'REPUBLISHED' },
        { type: 'supply.margin_breach', accountId: id, modelId: MODEL },
      ]);
    }, 5_000);
    expect(await pool.$queryRaw`SELECT 1 AS one`).toEqual([{ one: 1 }]);
  } finally {
    await line?.close();
    await single.app.close();
  }
});

it('keeps no connection while the caller is still open, and stops in time all the same', async () => {
  const id = await ending();
  const account = await w.t.db.supplyAccount.findUniqueOrThrow({ where: { id } });
  const { endsAt } = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
  const single = await startTestApp({
    env: { SYNTHETIC_SUPPLIER_URL: w.supplier.url },
    singleConnection: true,
  });
  const publish = vi.spyOn(single.app.get<EventBus>(EVENT_BUS), 'publish');
  const costs = single.app.get<SupplyCostPort>(SUPPLY_COST_PORT, { strict: false });
  const pool = single.app.get(PrismaService).client;
  const renewal = input(id, account.agreementId, endsAt);
  let stopped = 0;
  // The caller's transaction is on another pool, so the only connection here is for the questions.
  await w.t.db.$transaction(
    async (transaction) => {
      await costs.recordTermExpenses(renewal, { transaction });
      for (let i = 0; i < 20; i += 1) {
        const from = performance.now();
        await pool.$transaction(async (tx) => tx.$queryRaw`SELECT 1`);
        expect(performance.now() - from).toBeLessThan(1_000);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const from = performance.now();
      await single.app.close();
      stopped = performance.now() - from;
    },
    { timeout: 25_000 },
  );
  expect(stopped).toBeLessThan(10_000);
  expect(publish).not.toHaveBeenCalled();
  const log = single.logs();
  expect(log).toContain(`account=${id} term=${renewal.termId} version=`);
  expect(log).toContain('the process stops, its transaction is still open');
  await w.t.app.get(TermRatesService).announced();
});
