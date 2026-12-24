import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EVENT_BUS,
  type DomainEvent,
  type SupplyAccountDto,
  type SupplyRenewalDto,
  type SupplyRenewalSummaryDto,
  type SupplyTermDto,
} from '@muxai/contracts';
import { InProcessEventBus } from '../../../src/common/events/in-process-event-bus.ts';
import {
  ExpiryService,
  planExpiry,
  type ExpiryFacts,
} from '../../../src/domains/supply/inventory/expiry.service.ts';
import {
  activeAccount,
  approved,
  archiveLeftovers,
  DAY,
  newAccount,
  startInventory,
  term,
  type Inventory,
} from './harness.ts';

describe('planExpiry', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const day = (n: number) => new Date(now.getTime() + n * DAY);
  const facts = (
    terms: [number, number, number[]?][],
    extra: Partial<ExpiryFacts> = {},
  ): ExpiryFacts => ({
    state: 'ACTIVE',
    warningDays: [14, 7, 3, 1],
    terms: terms.map(([from, to, notices = []], index) => ({
      id: `t${index}`,
      startsAt: day(from),
      endsAt: day(to),
      notices,
    })),
    ...extra,
  });

  it('warns at each threshold, once, and inclusive of the exact moment', () => {
    expect(planExpiry(facts([[-10, 15]]), now)).toEqual({ to: null, notice: null });
    expect(planExpiry(facts([[-10, 14]]), now)).toMatchObject({
      to: 'EXPIRING',
      notice: { termId: 't0', threshold: 14, daysLeft: 14, passed: [] },
    });
    const again = facts([[-10, 14, [14]]], { state: 'EXPIRING' });
    expect(planExpiry(again, now)).toEqual({ to: null, notice: null });
  });

  it('does not ask to renew a usage bundle, but says when it has ended', () => {
    const bundle = { renews: false };
    expect(planExpiry(facts([[-10, 14]], bundle), now)).toEqual({ to: 'EXPIRING', notice: null });
    expect(planExpiry(facts([[-10, 0]], bundle), now)).toMatchObject({
      to: 'EXPIRED',
      notice: { termId: 't0', threshold: 0 },
    });
  });

  it('sends one message, not a pile, after a pause', () => {
    const { notice } = planExpiry(facts([[-10, 2.5]]), now);
    expect(notice).toMatchObject({ threshold: 3, daysLeft: 3 });
    expect(notice?.passed.sort()).toEqual([14, 7]);
  });

  it('looks at the end of uninterrupted cover', () => {
    expect(
      planExpiry(
        facts([
          [-10, 2],
          [2, 40],
        ]),
        now,
      ),
    ).toEqual({ to: null, notice: null });
    // A gap is an interruption.
    expect(
      planExpiry(
        facts([
          [-10, 2],
          [5, 40],
        ]),
        now,
      ).to,
    ).toBe('EXPIRING');
    expect(
      planExpiry(
        facts([
          [-10, -1],
          [5, 40],
        ]),
        now,
      ),
    ).toEqual({ to: null, notice: null });
    const renewed = facts(
      [
        [-10, 2, [14, 3]],
        [2, 40],
      ],
      { state: 'EXPIRING' },
    );
    expect(planExpiry(renewed, now)).toEqual({ to: 'ACTIVE', notice: null });
  });

  it('expires at the end and leaves decisions of people alone', () => {
    expect(planExpiry(facts([[-10, 0]]), now)).toMatchObject({
      to: 'EXPIRED',
      notice: { threshold: 0 },
    });
    for (const state of ['SUSPENDED', 'DISABLED'] as const)
      expect(planExpiry(facts([[-10, 0]], { state }), now).to).toBeNull();
    for (const state of ['DEGRADED', 'SUSPENDED', 'QUOTA_EXHAUSTED'] as const)
      expect(planExpiry(facts([[-10, 2]], { state }), now).to).toBeNull();
    expect(planExpiry(facts([[-10, 0]], { state: 'ARCHIVED' }), now)).toEqual({
      to: null,
      notice: null,
    });
    expect(planExpiry(facts([[-10, 2]], { warningDays: [] }), now)).toEqual({
      to: null,
      notice: null,
    });
  });
});

describe('renewals and expiry warnings', () => {
  let i: Inventory;
  let agreementId: string;
  const events: DomainEvent[] = [];
  beforeAll(async () => {
    i = await startInventory();
    await archiveLeftovers(i);
    agreementId = (await approved(i, { validTo: null })).id;
    const bus = i.t.app.get<InProcessEventBus>(EVENT_BUS);
    bus.subscribe('supply.expiring', (event) => void events.push(event));
    bus.subscribe('supply.expired', (event) => void events.push(event));
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const run = async () => {
    await i.t.app.get(ExpiryService).run();
    await i.t.app.get<InProcessEventBus>(EVENT_BUS).drain();
  };
  const get = (id: string) => i.ok<SupplyAccountDto>('GET', `/accounts/${id}`);
  const renewal = (days: number) => {
    const { startsAt: _start, ...rest } = term(i);
    return { ...rest, endsAt: i.at(days * DAY) };
  };

  it('announces 14, 7, 3, 1 days and the expiry once each, to every operator', async () => {
    const account = await activeAccount(i, agreementId); // 29 days left
    const mine = () => events.filter((e) => 'accountId' in e && e.accountId === account.id);
    await run();
    expect(mine()).toEqual([]);
    for (const [forward, left] of [
      [15, 14],
      [7, 7],
      [4, 3],
      [2, 1],
    ] as const) {
      await i.advance(forward * DAY + (left === 14 ? 1000 : 0));
      await Promise.all([run(), run()]);
      expect(mine().at(-1)).toMatchObject({ type: 'supply.expiring', daysLeft: left });
      expect((await get(account.id)).state).toBe('EXPIRING');
    }
    await i.advance(DAY);
    await run();
    await run();
    expect(mine().map((e) => e.type)).toEqual([
      ...Array(4).fill('supply.expiring'),
      'supply.expired',
    ]);
    expect((await get(account.id)).state).toBe('EXPIRED');

    const rows = await i.t.db.notification.findMany({
      where: {
        userId: i.actor.userId,
        params: { path: ['accountName'], equals: account.displayName },
      },
    });
    expect(rows.map((row) => row.kind).sort()).toEqual([
      'supply.expired',
      ...Array(4).fill('supply.expiring'),
    ]);
    expect(rows.every((row) => row.workspaceId === null)).toBe(true);
    // The supplier-side setting is a note; nothing is renewed by the system.
    expect(await i.t.db.supplyTerm.count({ where: { accountId: account.id } })).toBe(1);
  });

  it('delivers a recorded warning later when a subscriber failed or the process died', async () => {
    const account = await activeAccount(i, agreementId, { warningDays: [40] });
    const [term] = await i.ok<SupplyTermDto[]>('GET', `/accounts/${account.id}/terms`);
    const mine = () => events.filter((e) => 'accountId' in e && e.accountId === account.id);
    const told = () =>
      i.t.db.notification.count({
        where: {
          userId: i.actor.userId,
          params: { path: ['accountName'], equals: account.displayName },
        },
      });
    const notice = () =>
      i.t.db.supplyExpiryNotice.findFirstOrThrow({ where: { termId: term?.id ?? '' } });

    // A subscriber that is down: the state changes, the message waits.
    const createMany = vi
      .spyOn(i.t.db.notification, 'createMany')
      .mockRejectedValue(new Error('unavailable'));
    await run();
    createMany.mockRestore();
    expect((await get(account.id)).state).toBe('EXPIRING');
    expect(await told()).toBe(0);
    expect(await notice()).toMatchObject({ announced: true, daysLeft: 29, deliveredAt: null });

    await i.advance(DAY);
    await run();
    expect(await told()).toBe(1);
    // The delayed message is the one that was recorded.
    expect(mine().map((e) => 'daysLeft' in e && e.daysLeft)).toEqual([29, 29]);
    expect((await notice()).deliveredAt).not.toBeNull();

    // Killed after sending and before marking: sent again, shown once.
    await i.t.db.supplyExpiryNotice.updateMany({
      where: { termId: term?.id ?? '' },
      data: { deliveredAt: null },
    });
    await Promise.all([run(), run(), run()]);
    await run();
    expect(mine()).toHaveLength(3);
    expect(await told()).toBe(1);
  });

  it('does not let a subscriber that hangs hold the job', async () => {
    const service = i.t.app.get(ExpiryService);
    const { limits } = service as unknown as { limits: { noticeMs: number; runMs: number } };
    const normal = { ...limits };
    const bus = i.t.app.get<InProcessEventBus>(EVENT_BUS);
    let release = () => {};
    const hanging = new Promise<void>((resolve) => (release = resolve));
    let hangs = true;
    bus.subscribe('supply.expiring', () => (hangs ? hanging : undefined));
    const [first, second] = [
      await activeAccount(i, agreementId, { warningDays: [40] }),
      await activeAccount(i, agreementId, { warningDays: [40] }),
    ];
    const open = () =>
      i.t.db.supplyExpiryNotice.count({
        where: { term: { accountId: { in: [first.id, second.id] } }, deliveredAt: null },
      });
    try {
      Object.assign(limits, { noticeMs: 50, runMs: 5_000 });
      await service.run();
      expect(await open()).toBe(2);
      // The states do not wait for it, in this run and in the next one.
      expect((await get(first.id)).state).toBe('EXPIRING');
      const third = await activeAccount(i, agreementId, { warningDays: [40] });
      Object.assign(limits, { noticeMs: 5_000, runMs: 50 });
      await service.run();
      expect((await get(third.id)).state).toBe('EXPIRING');
    } finally {
      Object.assign(limits, normal);
      hangs = false;
      release();
    }
    await run();
    expect(await open()).toBe(0);
  });

  it('continues after a renewal, which only an operator records', async () => {
    const { id } = await activeAccount(i, agreementId, { autoRenewal: true });
    await i.advance(20 * DAY);
    await run();
    expect((await get(id)).state).toBe('EXPIRING');
    expect(await i.t.db.supplyTerm.count({ where: { accountId: id } })).toBe(1);
    const next = await i.ok<SupplyTermDto>('POST', `/accounts/${id}/renewals`, renewal(60));
    const [, first] = await i.ok<SupplyTermDto[]>('GET', `/accounts/${id}/terms`);
    expect(next).toMatchObject({ sequence: 2, startsAt: first?.endsAt });
    expect(i.others.expenses.at(-1)?.lines[0]).toMatchObject({
      kind: 'RENEWAL',
      idempotencyKey: `term:${next.id}:RENEWAL`,
    });
    expect((await get(id)).state).toBe('ACTIVE');
    const history = await i.ok<SupplyTermDto[]>('GET', `/renewals/history?accountId=${id}`);
    expect(history.map((t) => t.id)).toEqual([next.id]);

    const early = { ...renewal(90), startsAt: i.at(0) };
    expect((await i.fails(409, 'POST', `/accounts/${id}/renewals`, early)).code).toBe(
      'TERM_OVERLAP',
    );
    const fresh = await newAccount(i, agreementId);
    expect((await i.fails(409, 'POST', `/accounts/${fresh.id}/renewals`, renewal(9))).code).toBe(
      'NO_PREVIOUS_TERM',
    );
  });

  it('uses configurable days, in general and per account', async () => {
    const own = await activeAccount(i, agreementId, { warningDays: [40] });
    const none = await activeAccount(i, agreementId, { warningDays: [] });
    const general = await activeAccount(i, agreementId);
    await run();
    const states = async () =>
      Promise.all([own, none, general].map(async ({ id }) => (await get(id)).state));
    expect(await states()).toEqual(['EXPIRING', 'ACTIVE', 'ACTIVE']);
    try {
      await i.fails(400, 'PUT', '/renewals/settings', { warningDays: [0] });
      await i.ok('PUT', '/renewals/settings', { warningDays: [3, 30, 3] });
      expect(await i.ok('GET', '/renewals/settings')).toMatchObject({ warningDays: [30, 3] });
      await run();
      expect(await states()).toEqual(['EXPIRING', 'ACTIVE', 'EXPIRING']);
    } finally {
      await i.t.db.supplyInventorySettings.deleteMany();
    }
    await run();
    expect(await states()).toEqual(['EXPIRING', 'ACTIVE', 'ACTIVE']);
  });

  it('lists what ends soon with its budget, soonest first', async () => {
    const mine = await approved(i, { validTo: null });
    const plan = await i.ok<{ id: string }>('POST', '/plans', {
      supplierId: mine.supplierId,
      name: 'Monthly',
      billingCycle: 'MONTHLY',
      currency: 'EUR',
      listPrice: '19.99',
    });
    const add = async (days: number) => {
      const { id } = await newAccount(i, mine.id, { planId: plan.id });
      await i.ok('POST', `/accounts/${id}/terms`, term(i, -DAY, days * DAY));
      return id;
    };
    const [late, soon, middle] = [await add(50), await add(3), await add(20)];
    const list = (query: string) =>
      i.ok<SupplyRenewalDto[]>('GET', `/renewals/upcoming?supplierId=${mine.supplierId}&${query}`);
    const items = await list('days=30');
    expect(items.map((r) => r.accountId)).toEqual([soon, middle]);
    expect(items[0]).toMatchObject({
      daysLeft: 3,
      budget: { basis: 'LAST_LANDED_COST', usd: '30.000000000' },
      listPrice: { amount: '19.99', currency: 'EUR' },
    });
    expect((await list('days=60')).map((r) => r.accountId)).toEqual([soon, middle, late]);
    const first = await i.operator.request(
      'GET',
      `/api/admin/supply/renewals/upcoming?supplierId=${mine.supplierId}&days=60&limit=2`,
    );
    const cursor = first.json<{ nextCursor: string }>().nextCursor;
    expect((await list(`days=60&limit=2&cursor=${cursor}`)).map((r) => r.accountId)).toEqual([
      late,
    ]);
    expect(
      await i.ok<SupplyRenewalSummaryDto>(
        'GET',
        `/renewals/summary?supplierId=${mine.supplierId}&days=30`,
      ),
    ).toEqual({ days: 30, count: 2, ended: 0, budgetUsd: '60.000000000', unknownBudgets: 0 });
  });
});
