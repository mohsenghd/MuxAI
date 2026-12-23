// A renewal changes the cost of the capacity while customers use it, operators publish rates and
// months are closed. Which rate is in force afterwards never depends on who came a moment earlier,
// nothing is half recorded, and nobody waits for a month that is being closed.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EVENT_BUS,
  SUPPLY_NO_RATE_MODEL_ID,
  type DomainEvent,
  type EventBus,
  type SupplyCostRateDto,
} from '@muxai/contracts';
import { ProcurementReconciliationService } from '../../../src/domains/supply/economics/procurement-reconciliation.service.ts';
import { TermRatesService } from '../../../src/domains/supply/economics/term-rates.service.ts';
import { createUser, login, startTestApp } from '../../identity/helpers.ts';
import { Gate } from './overlap.ts';
import { at, World, type Customer } from './world.ts';

const HOUR = 3_600_000;
let w: World;
let customer: Customer;
let gate: Gate;
let events: DomainEvent[];
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
  gate = await Gate.open(w.t.env.DATABASE_URL);
  const bus = w.t.app.get<EventBus>(EVENT_BUS);
  const publish = bus.publish.bind(bus);
  events = [];
  vi.spyOn(bus, 'publish').mockImplementation((event) => {
    events.push(event);
    return publish(event);
  });
});
afterEach(async () => {
  w.t.clock.reset();
  await w.control.clock({ reset: true });
  await w.retireAll();
});
afterAll(async () => {
  expect(await w.t.app.get(ProcurementReconciliationService).findDifferences()).toEqual([]);
  await gate.close();
  await w.stop();
});

const status = async () => (await w.chat(customer)).statusCode;
const renewal = (price: string, extra: object = {}) => ({
  endsAt: at(120),
  purchasedAt: at(-1),
  currency: 'USD',
  price,
  ...extra,
});
const renew = (id: string, price: string, extra: object = {}) =>
  w.raw('POST', `/accounts/${id}/renewals`, renewal(price, extra));
/** The allowance says which inputs a version was computed from. */
const card = async (accountId: string, allowance: string, extra: object = {}) => ({
  accountId,
  termId: (await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId } })).id,
  allowance,
  allowanceUnit: 'TOKENS_TOTAL',
  targetUtilizationBps: 8_000,
  ...extra,
});
const inForce = async (accountId: string): Promise<SupplyCostRateDto[]> =>
  w.ok('GET', `/cost-rates?accountId=${accountId}&current=true`);
const allowances = async (accountId: string) => [
  ...new Set((await inForce(accountId)).map((rate) => rate.inputs.allowance)),
];
const versions = async (accountId: string) =>
  new Set(
    (await w.t.db.supplyCostRate.findMany({ where: { accountId } })).map((row) => row.versionId),
  ).size;
const announced = () => w.t.app.get(TermRatesService).announced();
const outcomes = (accountId: string) =>
  events.flatMap((e) =>
    e.type === 'supply.rates_after_term' && e.accountId === accountId ? [e.outcome] : [],
  );

/** An account whose term ends in an hour. */
const ending = async () => (await w.supply(customer, 1, { termEndsAt: at(1 / 24) })).accounts[0]!;

describe('a rate of the operator and a renewal', () => {
  it.each(['the rate first', 'the renewal first'])(
    'at the same moment, %s: what the operator stated about the plan is not lost',
    async (order) => {
      const id = await ending();
      await w.advance(HOUR + 60_000); // renewed late: both count from now
      const stated = await card(id, '2000000000');
      const publish = () => w.raw('POST', '/cost-rates', stated);
      const pay = () => renew(id, '40');
      const moment = (when: string): [string, string, string] => [
        'supply_cost_rates',
        'INSERT',
        `NEW.account_id = '${id}' AND ${when}`,
      ];
      const { answers } =
        order === 'the rate first'
          ? await gate.overlap(moment('NEW.allowance = 2000000000'), publish, pay)
          : await gate.overlap(moment('NEW.allowance <> 2000000000'), pay, publish);
      if (order === 'the rate first')
        expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
      else {
        // The term the operator named is over by then: the refusal names the one to publish for.
        const { id: termId } = await w.t.db.supplyTerm.findFirstOrThrow({
          where: { accountId: id, sequence: 2 },
        });
        expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 400]);
        expect(answers[1].json()).toMatchObject({
          error: { details: { field: 'termId', termId } },
        });
        await w.ok('POST', '/cost-rates', { ...stated, termId });
      }
      // One after the other: the renewal follows the new card, or the new card replaces its rate.
      expect(await allowances(id)).toEqual(['2000000000']);
    },
  );

  it('a correct rate published after an early renewal is still in force when the term begins', async () => {
    const id = await ending();
    expect((await renew(id, '10')).statusCode).toBe(201); // the smaller plan, half the allowance
    await announced();
    expect(outcomes(id)).toEqual(['REPUBLISHED']); // "review the rate"
    const { id: termId } = await w.t.db.supplyTerm.findFirstOrThrow({
      where: { accountId: id, sequence: 2 },
    });
    await w.ok('POST', '/cost-rates', await card(id, '500000000', { termId }));
    // A rate belongs to its term: until that begins, the one of the running term counts.
    expect(await allowances(id)).toEqual(['1000000000']);
    await w.advance(HOUR + 60_000);
    expect(await allowances(id)).toEqual(['500000000']);
  });
});

it('a term recorded into a gap prices that gap only', async () => {
  const id = await ending();
  const [gap, next] = [at(1 / 24), at(2)];
  // The next purchase costs what the first one did, so it publishes nothing.
  await w.ok('POST', `/accounts/${id}/terms`, {
    startsAt: next,
    endsAt: at(30),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '20',
  });
  await w.ok('POST', `/accounts/${id}/terms`, {
    startsAt: gap,
    endsAt: next,
    purchasedAt: at(-1),
    currency: 'USD',
    price: '1',
  });
  const costAt = async (ms: number) => {
    const rows = await w.t.db.supplyCostRate.findMany({
      where: { accountId: id, validFrom: { lte: new Date(ms) } },
      orderBy: [{ validFrom: 'desc' }, { sequence: 'desc' }],
    });
    return rows[0]!.landedCost;
  };
  expect(await costAt(Date.parse(gap))).toBe(1_000_000_000n);
  expect(await costAt(Date.parse(next))).toBe(20_000_000_000n);
});

it('two renewals of the same period at once: one term, one payment, one version, ten times', async () => {
  for (let run = 0; run < 10; run += 1) {
    const id = await ending();
    const { endsAt } = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
    const same = { startsAt: endsAt.toISOString() };
    const answers = await Promise.all(['40', '40', '60'].map((price) => renew(id, price, same)));
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409, 409]);
    expect(await w.t.db.supplyExpense.count({ where: { accountId: id } })).toBe(2);
    expect(await versions(id)).toBe(2);
    await announced();
    expect(outcomes(id)).toEqual(['REPUBLISHED']);
    await w.retireAll();
  }
}, 60_000);

it('a request on its way keeps its rate when a late renewal is recorded, and the next one has the new', async () => {
  const id = (await w.supply(customer, 1)).accounts[0]!;
  const [old] = await inForce(id);
  // The first term is over in a second; the renewal comes when its successor has begun already.
  const { answers } = await gate.overlap(
    ['supply_capacity_reservations', 'INSERT', `NEW.account_id = '${id}'`],
    status,
    () =>
      w.raw('POST', `/accounts/${id}/terms`, {
        ...renewal('0.000000019'),
        startsAt: at(29),
      }),
  );
  expect([answers[0], answers[1].statusCode]).toEqual([200, 201]);
  const attempts = () =>
    w.t.db.usageAttempt.findMany({ where: { supplyAccountId: id }, orderBy: { id: 'asc' } });
  const [first] = await attempts();
  expect(first!.costRateId).toBe(old!.id);
  const rows = await w.t.db.supplyCostRate.findMany({
    where: { accountId: id },
    orderBy: { sequence: 'asc' },
  });
  expect(rows).toHaveLength(2);
  // 19 nano-USD for 800M usable tokens: 0.02375 nano-USD per 1M tokens, rounded up to one.
  expect(rows[1]).toMatchObject({ input: 1n, output: 1n, landedCost: 19n });
  await w.advance(29 * 24 * HOUR);
  expect(await attempts()).toEqual([first]);
}, 30_000);

it('the rate of a renewal, by hand', async () => {
  const id = (await w.supply(customer, 1)).accounts[0]!;
  await w.ok('POST', '/cost-rates', await card(id, '333333333', { targetUtilizationBps: 7_300 }));
  const res = await renew(id, '19.99', {
    procurementTax: '1.7991',
    initialVerification: '0.000000001',
    otherCosts: '0.33',
  });
  expect(res.statusCode, res.body).toBe(201);
  const row = await w.t.db.supplyCostRate.findFirstOrThrow({
    where: { accountId: id },
    orderBy: { sequence: 'desc' },
  });
  // 22.119100001 USD x 1M / (333,333,333 x 0.73) = 0.090900411054..., up in the ninth digit.
  expect(row.landedCost).toBe(22_119_100_001n);
  expect([row.input, row.cachedInput, row.cacheWrite, row.output]).toEqual(
    Array.from({ length: 4 }, () => 90_900_412n),
  );
  await w.t.app.get(TermRatesService).announced();
});

describe('while a month of the account is being closed', () => {
  /** The lock a close holds, for as long as `work` takes. */
  async function closing<T>(accountId: string, work: () => Promise<T>): Promise<T> {
    const db = new Client({ connectionString: w.t.env.DATABASE_URL });
    await db.connect();
    try {
      await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
        `supply.expenses:${accountId}`,
      ]);
      return await work();
    } finally {
      await db.end();
    }
  }
  const traces = async (accountId: string) => ({
    terms: await w.t.db.supplyTerm.count({ where: { accountId } }),
    expenses: await w.t.db.supplyExpense.count({ where: { accountId } }),
    versions: await versions(accountId),
    audits: await w.t.db.auditLogEntry.count({ where: { targetId: accountId } }),
    outcomes: outcomes(accountId),
  });

  it('a renewal and an expense are refused without a trace and can be repeated; nobody else waits', async () => {
    const { accounts } = await w.supply(customer, 2);
    const [id, other] = accounts as [string, string];
    const expense = {
      accountId: id,
      kind: 'OTHER_FEE',
      amount: '3',
      currency: 'USD',
      paidAt: at(-1),
      recognition: 'IMMEDIATE',
      idempotencyKey: randomUUID(),
    };
    const before = await traces(id);
    await closing(id, async () => {
      const refused = Promise.all([renew(id, '40'), w.raw('POST', '/expenses', expense)]);
      let answered = false;
      void refused.then(() => (answered = true));
      // The refused ones wait meanwhile; the others are through before that.
      expect((await renew(other, '40')).statusCode).toBe(201);
      const elsewhere = { ...expense, accountId: other, idempotencyKey: randomUUID() };
      expect((await w.raw('POST', '/expenses', elsewhere)).statusCode).toBe(201);
      expect(await Promise.all(Array.from({ length: 10 }, status))).toEqual(
        Array.from({ length: 10 }, () => 200),
      );
      expect(answered).toBe(false);
      for (const res of await refused)
        expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([
          409,
          'SUPPLY_EXPENSES_BUSY',
        ]);
    });
    expect(await traces(id)).toEqual(before);
    // No connection of the pool has kept the short limit.
    const limits = await Promise.all(
      Array.from(
        { length: 40 },
        () => w.t.db.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`,
      ),
    );
    expect(new Set(limits.map(([row]) => row!.lock_timeout))).toEqual(new Set(['0']));

    expect((await renew(id, '40')).statusCode).toBe(201);
    const recorded = await Promise.all([1, 2].map(() => w.raw('POST', '/expenses', expense)));
    expect(new Set(recorded.map((res) => res.json<{ data: { id: string } }>().data.id)).size).toBe(
      1,
    );
    await announced();
    expect(await traces(id)).toMatchObject({
      terms: before.terms + 1,
      expenses: before.expenses + 2,
      versions: before.versions + 1,
      outcomes: ['REPUBLISHED'],
    });
    await w.expectClosedBooks(customer, accounts);
  }, 30_000);

  it('a renewal that fails after its rates were written leaves nothing, tells nobody and can be repeated', async () => {
    const id = await ending();
    const before = await traces(id);
    await w.t.db.$executeRawUnsafe(`CREATE FUNCTION vega_fail() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'the disk is full'; END $$`);
    await w.t.db.$executeRawUnsafe(`CREATE TRIGGER vega_fail BEFORE INSERT ON supply_terms
      FOR EACH ROW EXECUTE FUNCTION vega_fail()`);
    try {
      expect((await renew(id, '40')).statusCode).toBe(500);
      expect((await renew(id, '0')).statusCode).toBe(500);
    } finally {
      await w.t.db.$executeRawUnsafe('DROP FUNCTION vega_fail() CASCADE');
    }
    await announced();
    expect(await traces(id)).toEqual(before);
    expect((await renew(id, '0')).statusCode).toBe(201);
    await announced();
    expect(outcomes(id)).toEqual(['NO_RATE']);
    const rows = await w.t.db.supplyCostRate.findMany({
      where: { accountId: id },
      orderBy: { sequence: 'asc' },
    });
    expect(rows.map((row) => row.modelId)).toEqual([null, SUPPLY_NO_RATE_MODEL_ID]);
  });
});

it('twenty renewals at once on a pool of one: each is stored and told, none waits for its notice', async () => {
  const agreementId = await w.agreement(await w.supplierId());
  const poolId = await w.pool([customer.workspaceId]);
  const accounts: string[] = [];
  for (let i = 0; i < 20; i += 1) accounts.push(await w.account({ agreementId, poolId }));
  const single = await startTestApp({
    env: { SYNTHETIC_SUPPLIER_URL: w.supplier.url },
    singleConnection: true,
  });
  const told: string[] = [];
  single.app.get<EventBus>(EVENT_BUS).subscribe('supply.rates_after_term', ({ accountId }) => {
    told.push(accountId);
    return Promise.resolve();
  });
  try {
    const operator = await login(single, await createUser(single, { isPlatformOperator: true }));
    const answers = await Promise.all(
      accounts.map((id) =>
        operator.request('POST', `/api/admin/supply/accounts/${id}/renewals`, renewal('40')),
      ),
    );
    expect(answers.map(({ statusCode }) => statusCode)).toEqual(accounts.map(() => 201));
    await single.app.get(TermRatesService).announced();
    expect(told.sort()).toEqual([...accounts].sort());
  } finally {
    await single.app.close();
  }
}, 60_000);
