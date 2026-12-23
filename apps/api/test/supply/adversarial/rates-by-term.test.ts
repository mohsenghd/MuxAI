// A planning rate belongs to a term. Whatever the order in which terms, rates and corrections are
// recorded, no term may be served at the cost of a cheaper one, and what changed is told once.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EVENT_BUS,
  type DomainEvent,
  type EventBus,
  type SupplyAccountDto,
  type SupplyCostRateDto,
} from '@muxai/contracts';
import { ProcurementReconciliationService } from '../../../src/domains/supply/economics/procurement-reconciliation.service.ts';
import { TermRatesService } from '../../../src/domains/supply/economics/term-rates.service.ts';
import { createUser, login, startTestApp } from '../../identity/helpers.ts';
import { World } from './world.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The same moment for the same day in the whole file. */
const today = Date.now();
const at = (days: number) => new Date(today + days * DAY).toISOString();
const usd = (amount: number) => BigInt(amount) * 1_000_000_000n;
let w: World;
let agreementId: string;
let events: DomainEvent[];
beforeAll(async () => {
  w = await World.start();
  agreementId = await w.agreement(await w.supplierId());
  const bus = w.t.app.get<EventBus>(EVENT_BUS);
  const publish = bus.publish.bind(bus);
  events = [];
  vi.spyOn(bus, 'publish').mockImplementation((event) => {
    events.push(event);
    return publish(event);
  });
});
afterEach(async () => {
  await w.t.app.get(TermRatesService).announced();
  w.t.clock.reset();
  await w.control.clock({ reset: true });
});
afterAll(async () => {
  expect(await w.t.app.get(ProcurementReconciliationService).findDifferences()).toEqual([]);
  await w.stop();
});

/** Without a term and without a rate. */
const account = async () =>
  (
    await w.ok<SupplyAccountDto>('POST', '/accounts', {
      displayName: `Terms ${randomUUID()}`,
      agreementId,
      providerId: w.providerId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
    })
  ).id;
const term = async (id: string, startsAt: string, endsAt: string, price: number) =>
  (
    await w.ok<{ id: string }>('POST', `/accounts/${id}/terms`, {
      startsAt,
      endsAt,
      purchasedAt: at(-1),
      currency: 'USD',
      price: String(price),
    })
  ).id;
const rate = (accountId: string, termId: string, extra: object = {}) =>
  w.raw('POST', '/cost-rates', {
    accountId,
    termId,
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    ...extra,
  });
const publish = async (accountId: string, termId: string, extra: object = {}) => {
  const res = await rate(accountId, termId, extra);
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ data: SupplyCostRateDto[] }>().data[0]!;
};
/** The first term (20 USD) ends on `end`; its rate is published. */
const running = async (end = at(10)) => {
  const id = await account();
  const first = await term(id, at(-1), end, 20);
  await publish(id, first);
  return { id, first };
};
/** Cost of the term that the rate in force at `moment` was computed from. */
const costAt = async (accountId: string, moment: string | Date, laterMs = 0) =>
  (
    await w.t.db.supplyCostRate.findFirst({
      where: { accountId, validFrom: { lte: new Date(new Date(moment).getTime() + laterMs) } },
      orderBy: [{ validFrom: 'desc' }, { sequence: 'desc' }],
    })
  )?.landedCost;
const told = async (accountId: string) => {
  await w.t.app.get(TermRatesService).announced();
  return events.flatMap((e) =>
    e.type === 'supply.rates_after_term' && e.accountId === accountId
      ? [`${e.termId} ${e.outcome}`]
      : [],
  );
};
const versions = (accountId: string, termId?: string) =>
  w.t.db.supplyCostRate.count({ where: { accountId, ...(termId ? { termId } : {}) } });
const expense = (accountId: string, termId: string, amount: string) =>
  w.ok('POST', '/expenses', {
    accountId,
    termId,
    kind: 'OTHER_FEE',
    amount,
    currency: 'USD',
    paidAt: at(-1),
    recognition: 'STRAIGHT_LINE',
    idempotencyKey: randomUUID(),
  });

describe('terms in any order', () => {
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  // Prices that also repeat: a term that costs what the one before does needs no version.
  const prices = [
    [30, 5, 40],
    [20, 5, 20],
    [5, 5, 20],
    [20, 40, 20],
  ];
  it.each(prices)('cost %i, %i and %i USD: each is served at its own cost', async (...costs) => {
    for (const order of orders) {
      const starts = [at(10), at(20), at(30), at(40)];
      const { id } = await running(starts[0]);
      for (const i of order) await term(id, starts[i]!, starts[i + 1]!, costs[i]!);
      const seen = await Promise.all(starts.slice(0, 3).map((start) => costAt(id, start)));
      expect(seen, order.join()).toEqual(costs.map(usd));
      expect(await costAt(id, starts[0]!, -1), order.join()).toBe(usd(20));
      const lines = await told(id);
      expect(new Set(lines).size, order.join()).toBe(lines.length);
      expect(lines.length).toBe((await versions(id)) - 1);
    }
  });

  it('eight terms recorded at the same moment are each served at their own cost', async () => {
    for (let run = 0; run < 5; run += 1) {
      const { id } = await running(at(1));
      const days = [1, 2, 3, 4, 5, 6, 7, 8];
      await Promise.all(days.map((day) => term(id, at(day), at(day + 1), (day * 7) % 5 || 20)));
      for (const row of await w.t.db.supplyTerm.findMany({ where: { accountId: id } }))
        if (row.sequence > 1) expect(await costAt(id, row.startsAt)).toBe(row.landedCost);
      expect(await told(id)).toHaveLength((await versions(id)) - 1);
    }
  }, 60_000);

  it('one between two that have versions changes neither of them', async () => {
    const { id } = await running(at(5));
    const third = await term(id, at(20), at(30), 30);
    const second = await term(id, at(5), at(10), 40);
    const before = await w.t.db.supplyCostRate.findMany({ where: { accountId: id } });
    const gap = await term(id, at(10), at(20), 1);
    expect([await versions(id, second), await versions(id, third)]).toEqual([1, 1]);
    expect(await w.t.db.supplyCostRate.findMany({ where: { termId: { not: gap }, accountId: id } }))
      .toEqual(before); // prettier-ignore
    expect(await told(id)).toEqual([third, second, gap].map((t) => `${t} REPUBLISHED`));
  });
});

describe('a rate by hand', () => {
  it('for a later term, before that has a version of its own: a term in the gap leaves it alone', async () => {
    const { id } = await running();
    const next = await term(id, at(20), at(30), 20); // the same cost, so no version
    const own = await publish(id, next, { allowance: '700000000' });
    expect(own).toMatchObject({ validFrom: at(20), current: false });
    await term(id, at(10), at(20), 1);
    expect(await versions(id, next)).toBe(1);
    expect(await costAt(id, at(20))).toBe(usd(20));
  });

  it('for the later term before any rate exists counts for that term only', async () => {
    const id = await account();
    const first = await term(id, at(-1), at(10), 1);
    const next = await term(id, at(10), at(20), 20);
    await publish(id, next);
    expect(await costAt(id, at(10), -1)).toBeUndefined();
    await publish(id, first);
    expect(await costAt(id, at(10), -1)).toBe(usd(1));
    expect(await costAt(id, at(10))).toBe(usd(20));
  });

  it('for the running term one second before the next begins does not outlive it', async () => {
    const { id, first } = await running(at(1 / 24));
    await term(id, at(1 / 24), at(20), 40);
    const { endsAt } = await w.t.db.supplyTerm.findUniqueOrThrow({ where: { id: first } });
    await w.advance(endsAt.getTime() - w.t.clock.now().getTime() - 1_000);
    expect(await publish(id, first, { allowance: '900000000' })).toMatchObject({ current: true });
    expect(await costAt(id, endsAt, -1)).toBe(usd(20));
    expect(await costAt(id, endsAt)).toBe(usd(40));
  });

  it('starts exactly with the term, and not a millisecond earlier', async () => {
    const { id } = await running();
    const start = at(10);
    const next = await term(id, start, at(20), 40);
    const count = await versions(id);
    const early = await rate(id, next, {
      validFrom: new Date(Date.parse(start) - 1).toISOString(),
    });
    expect([early.statusCode, early.json()]).toMatchObject([
      400,
      { error: { details: { field: 'validFrom', termStartsAt: start } } },
    ]);
    expect(await versions(id)).toBe(count);
    await publish(id, next, { validFrom: start, allowance: '700000000' });
    const row = await w.t.db.supplyCostRate.findFirstOrThrow({
      where: { accountId: id, validFrom: new Date(start) },
      orderBy: { sequence: 'desc' },
    });
    expect(row.allowance).toBe(700_000_000n);
  });

  it('is refused without a trace while a month is being closed, and can be repeated', async () => {
    const { id, first } = await running();
    const audits = () => w.t.db.auditLogEntry.count({ where: { targetId: id } });
    const before = [await versions(id), await audits()];
    const db = new Client({ connectionString: w.t.env.DATABASE_URL });
    await db.connect();
    try {
      await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`supply.expenses:${id}`]);
      const busy = await rate(id, first);
      expect([busy.statusCode, busy.json()]).toMatchObject([
        409,
        { error: { code: 'SUPPLY_EXPENSES_BUSY' } },
      ]);
    } finally {
      await db.end();
    }
    expect([await versions(id), await audits()]).toEqual(before);
    await publish(id, first);
  }, 30_000);
});

describe('no term is served at the cost of a cheaper one', () => {
  it('when the first rate of the account comes after both terms were recorded', async () => {
    const id = await account();
    const first = await term(id, at(-1), at(10), 5);
    await term(id, at(10), at(20), 50);
    await publish(id, first);
    expect(await costAt(id, at(10), -1)).toBe(usd(5));
    expect(await costAt(id, at(10))).not.toBe(usd(5));
  });

  it('when the cost of the running term was corrected downwards after an early renewal', async () => {
    const { id, first } = await running();
    await term(id, at(10), at(20), 20); // the same cost, so no version
    const wrong = await w.t.db.supplyExpense.findFirstOrThrow({ where: { termId: first } });
    await w.ok('POST', `/expenses/${wrong.id}/reverse`, { reason: 'It was the small plan' });
    await expense(id, first, '5');
    await publish(id, first);
    expect(await costAt(id, at(10), -1)).toBe(usd(5));
    expect(await costAt(id, at(10))).toBe(usd(20));
  });

  it('when a term is recorded before one whose cost was corrected upwards', async () => {
    const { id } = await running();
    const next = await term(id, at(20), at(30), 20);
    await expense(id, next, '30');
    await term(id, at(10), at(20), 1);
    expect(await costAt(id, at(20))).toBe(usd(50));
  });

  it('when a rate of the running term waits for the book until the next, dearer one has begun', async () => {
    const { id, first } = await running(at(1 / 24));
    await term(id, at(1 / 24), at(20), 40);
    const { endsAt } = await w.t.db.supplyTerm.findUniqueOrThrow({ where: { id: first } });
    await w.advance(endsAt.getTime() - w.t.clock.now().getTime() - 1_000);
    const db = new Client({ connectionString: w.t.env.DATABASE_URL });
    await db.connect();
    let answer: ReturnType<typeof rate>;
    try {
      await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`supply.expenses:${id}`]);
      answer = rate(id, first);
      await vi.waitFor(async () => {
        const waiting = await w.t.db.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`;
        expect(waiting).toHaveLength(1);
      });
      await w.advance(2_000);
    } finally {
      await db.end();
    }
    await answer;
    expect(await costAt(id, w.t.clock.now())).toBe(usd(40));
  });

  it('when a rate of a term is stated from a moment after its end', async () => {
    const { id, first } = await running();
    await term(id, at(10), at(20), 40);
    await rate(id, first, { validFrom: at(15) });
    expect(await costAt(id, at(15))).toBe(usd(40));
  });

  it('when a renewal is reversed whose rate is in force: the rate stays, a new one needs a cost', async () => {
    const { id } = await running(at(1 / 24));
    const next = await term(id, at(1 / 24), at(20), 40);
    await w.advance(HOUR + 60_000);
    const paid = await w.t.db.supplyExpense.findFirstOrThrow({ where: { termId: next } });
    await w.ok('POST', `/expenses/${paid.id}/reverse`, { reason: 'Refused by the bank' });
    expect(await costAt(id, w.t.clock.now())).toBe(usd(40));
    const free = await rate(id, next);
    expect([free.statusCode, free.json()]).toMatchObject([
      400,
      { error: { code: 'TERM_HAS_NO_COST' } },
    ]);
    await expense(id, next, '60');
    await publish(id, next);
    expect(await costAt(id, w.t.clock.now())).toBe(usd(60));
  });
});

describe('the edges of a term', () => {
  it('the end of one is the start of the next: that moment belongs to the next', async () => {
    const { id, first } = await running();
    const next = await term(id, at(10), at(20), 40);
    const count = await versions(id);
    const refused = await rate(id, first, { validFrom: at(10) });
    expect([refused.statusCode, refused.json()]).toMatchObject([
      400,
      { error: { details: { field: 'validFrom', termId: next, termStartsAt: at(10) } } },
    ]);
    expect(await versions(id)).toBe(count);
    await publish(id, first, { validFrom: new Date(Date.parse(at(10)) - 1).toISOString() });
    expect(await costAt(id, at(10), -1)).toBe(usd(20));
    expect(await costAt(id, at(10))).toBe(usd(40));
  });

  it('a rate that waits while the running term becomes free is allowed, and ends with its new cost', async () => {
    const { id, first } = await running(at(1 / 24));
    const next = await term(id, at(1 / 24), at(20), 40);
    const last = await term(id, at(20), at(30), 60);
    await w.advance(HOUR + 60_000);
    const paid = await w.t.db.supplyExpense.findFirstOrThrow({ where: { termId: next } });
    const db = new Client({ connectionString: w.t.env.DATABASE_URL });
    await db.connect();
    const waiting = (n: number) =>
      vi.waitFor(async () => {
        const rows = await w.t.db.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`;
        expect(rows).toHaveLength(n);
      });
    let answers: ReturnType<typeof rate>[];
    try {
      await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`supply.expenses:${id}`]);
      const reversal = w.raw('POST', `/expenses/${paid.id}/reverse`, { reason: 'Refunded' });
      await waiting(1);
      answers = [reversal, rate(id, first)];
      await waiting(2);
    } finally {
      await db.end();
    }
    expect((await Promise.all(answers)).map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    expect(await costAt(id, w.t.clock.now())).toBe(usd(20));
    expect(await costAt(id, at(20))).toBe(usd(60));
    expect(await versions(id, last)).toBe(1);
    await expense(id, next, '45');
    expect((await rate(id, first)).statusCode).toBe(400);
    await publish(id, next);
    expect(await costAt(id, w.t.clock.now())).toBe(usd(45));
    expect(await costAt(id, at(20))).toBe(usd(60));
  });

  it('a fee does not change a published rate: only a new one for that term does', async () => {
    const { id, first } = await running();
    const next = await term(id, at(10), at(20), 40);
    await expense(id, next, '30');
    await publish(id, first);
    expect([await versions(id, next), await costAt(id, at(10))]).toEqual([1, usd(40)]);
    await publish(id, next);
    expect(await costAt(id, at(10))).toBe(usd(70));
  });

  it('rates published at once give a later term one version, and never replace one stated for it', async () => {
    for (let run = 0; run < 10; run += 1) {
      const id = await account();
      const first = await term(id, at(-1), at(10), 5);
      const next = await term(id, at(10), at(20), 50);
      const last = await term(id, at(20), at(30), 70);
      const answers = await Promise.all([
        rate(id, first),
        rate(id, next, { allowance: '700000000' }),
        rate(id, first),
      ]);
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201]);
      const seen = [at(9), at(10), at(20)].map((moment) => costAt(id, moment));
      expect(await Promise.all(seen)).toEqual([usd(5), usd(50), usd(70)]);
      const inForce = await w.t.db.supplyCostRate.findFirstOrThrow({
        where: { accountId: id, termId: next },
        orderBy: [{ validFrom: 'desc' }, { sequence: 'desc' }],
      });
      expect(inForce.allowance).toBe(700_000_000n);
      expect(await versions(id, last)).toBe(1);
      const lines = await told(id);
      expect(new Set(lines).size).toBe(lines.length);
      expect(lines).toContain(`${last} REPUBLISHED`);
    }
  }, 60_000);
});

it('an API that stops right after the answer tells it once, and the next one does not repeat it', async () => {
  const { id } = await running();
  const lines: string[] = [];
  const start = async () => {
    const api = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: w.supplier.url } });
    api.app.get<EventBus>(EVENT_BUS).subscribe('supply.rates_after_term', (event) => {
      lines.push(event.accountId);
      return Promise.resolve();
    });
    return api;
  };
  const api = await start();
  const operator = await login(api, await createUser(api, { isPlatformOperator: true }));
  const res = await operator.request('POST', `/api/admin/supply/accounts/${id}/renewals`, {
    endsAt: at(20),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '40',
  });
  expect(res.statusCode, res.body).toBe(201);
  await api.app.close();
  expect(lines).toEqual([id]);
  const next = await start();
  await next.app.get(TermRatesService).announced();
  await next.app.close();
  expect(lines).toEqual([id]);
}, 60_000);
