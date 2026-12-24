// Test 7 and vectors C3, C4, C5, C10: every kind of reset under a controlled clock.
import { describe, expect, it } from 'vitest';
import type { SupplyQuotaDefinition } from '@muxai/database';
import { boundsAt } from '../../../src/domains/supply/capacity/window-bounds.ts';
import {
  DAY,
  define,
  held,
  MINUTE,
  request,
  SECOND,
  serve,
  START,
  success,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();
const at = (iso: string) => {
  world.now = new Date(iso);
};

describe('Test 7: resets', () => {
  it('C4: a fixed minute resets on the minute', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, { scopeId: account, allowance: 1n });
    at('2026-03-01T00:00:10Z');
    await serve(capacity, account);
    const refused = await capacity.reserve(request(account));
    expect(refused).toMatchObject({ ok: false, resetsAt: '2026-03-01T00:01:00.000Z' });
    at('2026-03-01T00:00:59.999Z');
    expect((await capacity.reserve(request(account))).ok).toBe(false);
    at('2026-03-01T00:01:00Z');
    await serve(capacity, account);
    const windows = await db.supplyQuotaWindow.findMany({
      where: { definitionId: quota.id },
      orderBy: { startsAt: 'asc' },
    });
    expect(windows.map((w) => [w.startsAt.toISOString(), w.consumed, w.current])).toEqual([
      ['2026-03-01T00:00:00.000Z', 1n, false],
      ['2026-03-01T00:01:00.000Z', 1n, true],
    ]);
  });

  it('fixed five minutes follow their anchor', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const anchorAt = new Date('2026-02-01T00:02:00Z');
    await define(db, { scopeId: account, allowance: 1n, windowSeconds: 300, anchorAt });
    at('2026-03-01T00:01:59Z');
    await serve(capacity, account);
    at('2026-03-01T00:02:00Z');
    await serve(capacity, account);
    expect(await capacity.reserve(request(account))).toMatchObject({
      ok: false,
      resetsAt: '2026-03-01T00:07:00.000Z',
    });
  });

  it('C3: rolling usage leaves one bucket late, never early', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, {
      scopeId: account,
      unit: 'TOKENS_TOTAL',
      windowKind: 'ROLLING',
      windowSeconds: 300,
      bucketSeconds: 30,
    });
    const id = held(
      await capacity.reserve(
        request(account, { estimate: { requests: 1, inputTokens: 60, maxOutputTokens: 0 } }),
      ),
    );
    await capacity.settle({
      ...success(id),
      usage: { ...(success(id).usage as object), inputTokens: 60 } as never,
    });
    const available = async () => (await windowOf(capacity, account, quota.id)).available;
    expect(await available()).toBe(40n);
    const big = request(account, {
      estimate: { requests: 1, inputTokens: 41, maxOutputTokens: 0 },
    });
    expect(await capacity.reserve(big)).toMatchObject({
      ok: false,
      resetsAt: '2026-03-01T00:05:30.000Z',
    });
    world.advance(5 * MINUTE + 30 * SECOND - 1);
    expect(await available()).toBe(40n);
    world.advance(1);
    expect(await available()).toBe(100n);
  });

  it('a rolling window never admits more than its allowance in any true window', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    await define(db, {
      scopeId: account,
      allowance: 10n,
      windowKind: 'ROLLING',
      windowSeconds: 60,
      bucketSeconds: 7,
    });
    const served: number[] = [];
    for (let step = 0; step < 90; step += 1) {
      if ((await capacity.reserve(request(account, { dryRun: true }))).ok) {
        await serve(capacity, account);
        served.push(world.now.getTime());
      }
      world.advance(3_300);
    }
    for (const start of served) {
      expect(served.filter((t) => t >= start && t < start + MINUTE).length).toBeLessThanOrEqual(10);
    }
    expect(served.length).toBeGreaterThan(30);
  });

  it('C10: weekly and monthly limits reset on their own boundaries', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const calendar = { windowKind: 'CALENDAR' as const, timeZone: 'UTC', scopeId: account };
    const week = await define(db, {
      ...calendar,
      calendarUnit: 'WEEK',
      anchorDay: 1,
      allowance: 2n,
    });
    const month = await define(db, { ...calendar, calendarUnit: 'MONTH', allowance: 3n });
    const consumed = async () => [
      (await windowOf(capacity, account, week.id)).consumed,
      (await windowOf(capacity, account, month.id)).consumed,
    ];
    at('2026-03-25T12:00:00Z'); // Wednesday
    await serve(capacity, account);
    await serve(capacity, account);
    expect(await capacity.reserve(request(account))).toMatchObject({
      ok: false,
      limitedBy: { definitionId: week.id },
      resetsAt: '2026-03-30T00:00:00.000Z',
    });
    at('2026-03-30T00:00:00Z'); // Monday
    expect(await consumed()).toEqual([0n, 2n]);
    await serve(capacity, account);
    expect(await capacity.reserve(request(account))).toMatchObject({
      ok: false,
      limitedBy: { definitionId: month.id },
      resetsAt: '2026-04-01T00:00:00.000Z',
    });
    at('2026-04-01T00:00:00Z');
    expect(await consumed()).toEqual([1n, 0n]);
    await serve(capacity, account);
  });

  it('a supplier schedule resets at the stated time and is stale without a new one', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, {
      scopeId: account,
      windowKind: 'SUPPLIER_SCHEDULE',
      nextResetAt: new Date('2026-03-01T05:00:00Z'),
      allowance: 10n,
      supplierKey: 'plan',
    });
    for (let i = 0; i < 10; i += 1) await serve(capacity, account);
    expect(await capacity.reserve(request(account))).toMatchObject({
      ok: false,
      resetsAt: '2026-03-01T05:00:00.000Z',
    });
    at('2026-03-01T05:00:00Z');
    expect(await windowOf(capacity, account, quota.id)).toMatchObject({
      consumed: 0n,
      stale: true,
      usableAllowance: 8n,
      available: 8n,
      confidence: 'LOW',
      windowEnd: null,
    });
    await serve(capacity, account);
    await capacity.recordSnapshot(account, {
      source: 'supplier',
      reportedAt: '2026-03-01T05:00:00Z',
      windows: [
        {
          key: 'plan',
          unit: 'REQUESTS',
          allowance: 10n,
          consumed: 0n,
          resetsAt: '2026-03-01T10:00:00Z',
          shared: false,
        },
      ],
    });
    expect(await windowOf(capacity, account, quota.id)).toMatchObject({
      consumed: 1n,
      stale: false,
      windowEnd: '2026-03-01T10:00:00.000Z',
    });
  });

  it('counts a request that crosses a boundary in the new window, and keeps room for it', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, { scopeId: account, allowance: 10n });
    const crossing: string[] = [];
    for (let i = 0; i < 4; i += 1) crossing.push(held(await capacity.reserve(request(account))));
    world.advance(MINUTE);
    let fresh = 0;
    while ((await capacity.reserve(request(account))).ok) fresh += 1;
    expect(fresh).toBe(6);
    for (const id of crossing) await capacity.settle(success(id));
    expect(await windowOf(capacity, account, quota.id)).toMatchObject({
      consumed: 4n,
      reserved: 6n,
      available: 0n,
    });
  });
});

describe('calendar boundaries', () => {
  const rule = (over: Partial<SupplyQuotaDefinition>) => ({
    windowKind: 'CALENDAR' as const,
    windowSeconds: null,
    anchorAt: null,
    calendarUnit: 'MONTH' as const,
    timeZone: 'UTC',
    anchorDay: 1,
    nextResetAt: null,
    renews: true,
    ...over,
  });
  const window = (over: Partial<SupplyQuotaDefinition>, now: string) => {
    const { startsAt, endsAt } = boundsAt(rule(over), new Date(now), null);
    return [startsAt.toISOString(), endsAt?.toISOString()];
  };

  it.each([
    // C5: midnight on the first day of the next month in that zone.
    ['Asia/Tehran', '2026-03-31T20:29:59Z', '2026-02-28T20:30:00.000Z', '2026-03-31T20:30:00.000Z'],
    ['Asia/Tehran', '2026-03-31T20:30:00Z', '2026-03-31T20:30:00.000Z', '2026-04-30T20:30:00.000Z'],
    [
      'America/New_York',
      '2026-03-15T00:00:00Z',
      '2026-03-01T05:00:00.000Z',
      '2026-04-01T04:00:00.000Z',
    ],
    ['UTC', '2026-12-31T23:59:59Z', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'],
  ])('month in %s at %s', (timeZone, now, start, end) => {
    expect(window({ timeZone }, now)).toEqual([start, end]);
  });

  it('day 31 is the last day of a shorter month', () => {
    expect(window({ anchorDay: 31 }, '2026-02-28T00:00:00Z')).toEqual([
      '2026-02-28T00:00:00.000Z',
      '2026-03-31T00:00:00.000Z',
    ]);
    expect(window({ anchorDay: 31 }, '2026-02-27T23:59:59Z')).toEqual([
      '2026-01-31T00:00:00.000Z',
      '2026-02-28T00:00:00.000Z',
    ]);
  });

  it('days of a clock change have 23 and 25 hours', () => {
    const day = { calendarUnit: 'DAY' as const, timeZone: 'Europe/Berlin' };
    expect(window(day, '2026-03-29T12:00:00Z')).toEqual([
      '2026-03-28T23:00:00.000Z',
      '2026-03-29T22:00:00.000Z',
    ]);
    expect(window(day, '2026-10-25T12:00:00Z')).toEqual([
      '2026-10-24T22:00:00.000Z',
      '2026-10-25T23:00:00.000Z',
    ]);
  });

  it('a day whose midnight is skipped starts at the clock change', () => {
    // Beirut 2024: 00:00 on 31 March became 01:00.
    const day = { calendarUnit: 'DAY' as const, timeZone: 'Asia/Beirut' };
    expect(window(day, '2024-03-31T12:00:00Z')).toEqual([
      '2024-03-30T22:00:00.000Z',
      '2024-03-31T21:00:00.000Z',
    ]);
  });

  it.each(['Asia/Tehran', 'America/New_York', 'Asia/Beirut', 'Australia/Lord_Howe', 'UTC'])(
    'windows in %s follow each other without gap or overlap',
    (timeZone) => {
      for (const calendarUnit of ['DAY', 'WEEK', 'MONTH'] as const) {
        const units = rule({ calendarUnit, timeZone, anchorDay: 3 });
        let now = new Date(START.getTime() - 400 * DAY);
        for (let i = 0; i < 60; i += 1) {
          const { startsAt, endsAt } = boundsAt(units, now, null);
          expect(startsAt.getTime()).toBeLessThanOrEqual(now.getTime());
          expect(endsAt?.getTime()).toBeGreaterThan(now.getTime());
          const end = endsAt as Date;
          expect(boundsAt(units, end, null).startsAt).toEqual(end);
          expect(boundsAt(units, new Date(end.getTime() - 1), null).startsAt).toEqual(startsAt);
          now = end;
        }
      }
    },
  );
});
