// SUPPLY_SPEC §19, Test 1: 50 synthetic subscriptions, half imported and half created one by one.
// Expenses are recorded by the real economics area; only the supplier's answer is simulated.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SUPPLY_ACCOUNT_STATES,
  type ApiPage,
  type SupplierAgreementDto,
  type SupplyAccountDto,
  type SupplyAccountEventDto,
  type SupplyAccountState,
  type SupplyExpenseDto,
  type SupplyImportResultDto,
  type SupplyPlanDto,
  type SupplyPoolDto,
  type SupplyQuotaGroupDto,
  type SupplyRenewalSummaryDto,
  type SupplyTermDto,
  type TransitionCause,
} from '@muxai/contracts';
import { OPERATOR_TARGETS } from '../../../src/domains/supply/inventory/account-lifecycle.ts';
import { writeCsv } from '../../../src/domains/supply/inventory/csv.ts';
import { ExpiryService } from '../../../src/domains/supply/inventory/expiry.service.ts';
import { createUser, createWorkspaceWith } from '../../identity/helpers.ts';
import {
  apiKey,
  approved,
  archiveLeftovers,
  BASE,
  DAY,
  startInventory,
  unique,
  type Inventory,
} from './harness.ts';

const TOTAL = 50;
/** Every fifth ends in 5 days, the others in 30. */
const endsIn = (n: number) => (n % 5 === 0 ? 5 : 30);

describe('Test 1: inventory of 50 synthetic subscriptions', () => {
  let i: Inventory;
  let agreements: [SupplierAgreementDto, SupplierAgreementDto];
  let planId: string;
  let group: SupplyQuotaGroupDto;
  let pool: SupplyPoolDto;
  let workspaceId: string;
  /** Account ID by number, 1 to 50. */
  const ids = new Map<number, string>();
  const idsWhere = (match: (n: number) => boolean) =>
    [...ids]
      .filter(([n]) => match(n))
      .map(([, id]) => id)
      .sort();
  const get = (id: string) => i.ok<SupplyAccountDto>('GET', `/accounts/${id}`);

  /** Every page of a listing. */
  const walk = async (query: string, limit = 7) => {
    const rows: SupplyAccountDto[] = [];
    for (let cursor: string | null = ''; cursor !== null;) {
      const url: string = `${BASE}/accounts?limit=${limit}&${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await i.operator.request('GET', url);
      expect(res.statusCode, res.body).toBe(200);
      const page = res.json<ApiPage<SupplyAccountDto>>();
      expect(page.data.length).toBeLessThanOrEqual(limit);
      rows.push(...page.data);
      cursor = page.nextCursor;
    }
    return rows;
  };
  const found = async (query: string) => (await walk(query, 100)).map((a) => a.id).sort();

  beforeAll(async () => {
    i = await startInventory({ realCosts: true });
    await archiveLeftovers(i);
    const [first, second] = [
      await approved(i, { validTo: null }),
      await approved(i, { validTo: null }),
    ];
    agreements = [first, second];
    planId = (
      await i.ok<{ id: string }>('POST', '/plans', {
        supplierId: first.supplierId,
        name: unique('Synthetic plan'),
        billingCycle: 'MONTHLY',
        currency: 'EUR',
        listPrice: '20',
      })
    ).id;
    group = await i.ok('POST', '/quota-groups', { agreementId: second.id, name: 'shared' });
    pool = await i.ok('POST', '/pools', { name: unique('Test 1') });
    workspaceId = await createWorkspaceWith(i.t, await createUser(i.t));
  });
  afterAll(async () => {
    await i.t.app.close();
  });

  it('creates 25 through the import and 25 through the API', async () => {
    const start = i.at(-DAY);
    const cost = { currency: 'EUR', rateToUsd: '1.1', price: '20', procurementTax: '2' };
    const header = [
      'supplierAccountReference',
      'displayName',
      'agreementId',
      'providerId',
      'supplyType',
      'planId',
      'termStartsAt',
      'termEndsAt',
      'purchasedAt',
      ...Object.keys(cost),
    ];
    const name = (n: number) => `Synthetic ${String(n).padStart(2, '0')}`;
    const rows = Array.from({ length: 25 }, (_, k) => k + 1).map((n) => [
      `syn-${n}`,
      name(n),
      agreements[0].id,
      'synthetic-a',
      'SUBSCRIPTION_CAPACITY',
      planId,
      start,
      i.at(endsIn(n) * DAY),
      start,
      ...Object.values(cost),
    ]);
    const csv = writeCsv([header, ...rows]);
    expect(
      await i.ok<SupplyImportResultDto>('POST', '/accounts/import', { csv, dryRun: true }),
    ).toMatchObject({ created: 25, failed: 0 });
    const result = await i.ok<SupplyImportResultDto>('POST', '/accounts/import', {
      csv,
      dryRun: false,
    });
    expect(result).toMatchObject({ created: 25, failed: 0 });
    for (const row of result.rows) ids.set(row.row, row.id as string);

    for (let n = 26; n <= TOTAL; n += 1) {
      const { id } = await i.ok<SupplyAccountDto>('POST', '/accounts', {
        supplierAccountReference: `syn-${n}`,
        displayName: name(n),
        agreementId: agreements[1].id,
        providerId: 'synthetic-b',
        supplyType: n > 45 ? 'DEDICATED_CAPACITY' : 'ENTERPRISE_CAPACITY',
        ...(n > 45 ? { dedicatedWorkspaceId: workspaceId } : { quotaGroupId: group.id }),
      });
      await i.ok('POST', `/accounts/${id}/terms`, {
        startsAt: start,
        endsAt: i.at(endsIn(n) * DAY),
        purchasedAt: start,
        ...cost,
      });
      ids.set(n, id);
    }
    expect(ids.size).toBe(TOTAL);
    for (const id of idsWhere((n) => n % 2 === 0))
      await i.ok('PUT', `/pools/${pool.id}/members/${id}`, {});
  });

  it('lists all of them once, in pages, in both orders', async () => {
    for (const [index, agreement] of agreements.entries()) {
      const own = idsWhere((n) => n <= 25 === (index === 0));
      for (const sort of ['newest', 'name']) {
        const rows = await walk(`agreementId=${agreement.id}&sort=${sort}`);
        expect(rows.map((a) => a.id).sort()).toEqual(own);
        const keys = rows.map((a) => (sort === 'name' ? a.displayName : a.createdAt));
        const sorted = [...keys].sort();
        expect(keys).toEqual(sort === 'name' ? sorted : sorted.reverse());
      }
    }
  });

  it('answers every filter and the search exactly', async () => {
    const [a, b] = agreements;
    const both = `&agreementId=${b.id}`;
    expect(await found(`supplierId=${a.supplierId}`)).toEqual(idsWhere((n) => n <= 25));
    expect(await found(`agreementId=${b.id}`)).toEqual(idsWhere((n) => n > 25));
    expect(await found(`providerId=synthetic-b${both}`)).toEqual(idsWhere((n) => n > 25));
    expect(await found(`providerId=synthetic-a${both}`)).toEqual([]);
    expect(await found(`planId=${planId}`)).toEqual(idsWhere((n) => n <= 25));
    expect(await found(`poolId=${pool.id}`)).toEqual(idsWhere((n) => n % 2 === 0));
    expect(await found(`quotaGroupId=${group.id}`)).toEqual(idsWhere((n) => n > 25 && n <= 45));
    expect(await found(`dedicatedWorkspaceId=${workspaceId}`)).toEqual(idsWhere((n) => n > 45));
    expect(await found(`supplyType=DEDICATED_CAPACITY${both}`)).toEqual(idsWhere((n) => n > 45));
    expect(await found(`state=PENDING_SETUP${both}`)).toEqual(idsWhere((n) => n > 25));
    expect(await found(`state=ACTIVE${both}`)).toEqual([]);
    expect(await found(`routingEnabled=false${both}`)).toEqual(idsWhere((n) => n > 25));
    expect(await found(`routingEnabled=true${both}`)).toEqual([]);
    const soon = encodeURIComponent(i.at(10 * DAY));
    expect(await found(`expiresBefore=${soon}${both}`)).toEqual(
      idsWhere((n) => n > 25 && n % 5 === 0),
    );
    expect(await found(`search=synthetic%204${both}`)).toEqual(idsWhere((n) => n >= 40 && n < 50));
    expect(await found(`search=syn-33${both}`)).toEqual([ids.get(33)]);
    expect(await found(`search=${ids.get(7)}`)).toEqual([ids.get(7)]);
    expect(
      await found(`poolId=${pool.id}&supplierId=${a.supplierId}&expiresBefore=${soon}`),
    ).toEqual(idsWhere((n) => n === 10 || n === 20));
  });

  it('has one exact cost record per subscription, and corrects it without rewriting history', async () => {
    const [a] = agreements;
    for (const id of ids.values()) {
      const terms = await i.ok<SupplyTermDto[]>('GET', `/accounts/${id}/terms`);
      // (20 + 2) EUR at 1.1
      expect(terms).toMatchObject([
        { sequence: 1, landedCost: '24.200000000', currentLandedCost: '24.200000000' },
      ]);
      const expenses = await i.ok<SupplyExpenseDto[]>('GET', `/expenses?accountId=${id}`);
      expect(expenses.map((e) => e.kind).sort()).toEqual(['PROCUREMENT_TAX', 'PURCHASE']);
    }
    expect(
      await i.ok<SupplyRenewalSummaryDto>(
        'GET',
        `/renewals/summary?supplierId=${a.supplierId}&days=10`,
      ),
    ).toMatchObject({ count: 5, budgetUsd: '121.000000000', unknownBudgets: 0 });

    // The list carries it, so a table needs no request per row.
    const listed = await walk(`agreementId=${a.id}`);
    expect(listed.every((x) => x.currentTerm?.currentLandedCost === '24.200000000')).toBe(true);
    const plans = await i.ok<SupplyPlanDto[]>('GET', `/plans?supplierId=${a.supplierId}`);
    expect(plans).toMatchObject([{ id: planId, supplierName: listed[0]?.supplierName }]);

    // The purchase really cost 21 EUR, and a fee of 1 EUR came later.
    const id = ids.get(1) as string;
    const [term] = await i.ok<SupplyTermDto[]>('GET', `/accounts/${id}/terms`);
    const purchase = await i.ok<SupplyExpenseDto[]>(
      'GET',
      `/expenses?accountId=${id}&kind=PURCHASE`,
    );
    await i.ok('POST', `/expenses/${purchase[0]?.id}/reverse`, { reason: 'wrong price typed' });
    const record = (kind: string, amount: string) =>
      i.ok('POST', '/expenses', {
        kind,
        amount,
        currency: 'EUR',
        rateToUsd: '1.1',
        paidAt: i.at(-1000),
        accountId: id,
        termId: term?.id,
        recognition: 'STRAIGHT_LINE',
        idempotencyKey: unique('test1-correction'),
      });
    await record('PURCHASE', '21');
    await record('OTHER_FEE', '1');
    // (21 + 2 + 1) EUR at 1.1
    expect(await i.ok('GET', `/accounts/${id}/terms`)).toMatchObject([
      { landedCost: '24.200000000', currentLandedCost: '26.400000000' },
    ]);
    expect(await i.ok('GET', '/economics/reconciliation')).toMatchObject({ ok: true });
  });

  it('takes every allowed lifecycle transition and refuses every other one', async () => {
    const [id] = idsWhere((n) => n === 2) as [string];
    await i.ok('PUT', `/accounts/${id}/credential`, apiKey());
    // From SUPPLY_SPEC §5 and S02 §5, written out here so that the table in the code is checked.
    const allowed: Record<SupplyAccountState, string> = {
      PENDING_SETUP: 'PENDING_VERIFICATION SUSPENDED DISABLED',
      PENDING_VERIFICATION: 'READY EXPIRED SUSPENDED DISABLED',
      READY: 'ACTIVE PENDING_VERIFICATION EXPIRED SUSPENDED DISABLED',
      ACTIVE: 'LIMITED QUOTA_EXHAUSTED DEGRADED MAINTENANCE EXPIRING EXPIRED SUSPENDED DISABLED',
      LIMITED: 'ACTIVE QUOTA_EXHAUSTED DEGRADED MAINTENANCE EXPIRING EXPIRED SUSPENDED DISABLED',
      QUOTA_EXHAUSTED: 'AWAITING_RESET ACTIVE MAINTENANCE EXPIRED SUSPENDED DISABLED',
      AWAITING_RESET: 'ACTIVE MAINTENANCE EXPIRED SUSPENDED DISABLED',
      DEGRADED: 'ACTIVE LIMITED QUOTA_EXHAUSTED MAINTENANCE EXPIRING EXPIRED SUSPENDED DISABLED',
      MAINTENANCE: 'ACTIVE PENDING_VERIFICATION EXPIRED SUSPENDED DISABLED',
      EXPIRING: 'ACTIVE QUOTA_EXHAUSTED DEGRADED MAINTENANCE EXPIRED SUSPENDED DISABLED',
      EXPIRED: 'PENDING_VERIFICATION READY SUSPENDED DISABLED',
      SUSPENDED: 'PENDING_VERIFICATION READY ACTIVE DISABLED',
      DISABLED: 'PENDING_VERIFICATION READY SUSPENDED',
      ARCHIVED: '',
    };
    const review: TransitionCause = {
      kind: 'operator',
      actorUserId: i.actor.userId,
      reason: 'lifecycle check',
    };
    const force = (state: SupplyAccountState) =>
      i.t.db.supplyAccount.update({
        where: { id },
        data: { state, archivedAt: state === 'ARCHIVED' ? new Date() : null },
      });
    let taken = 0;
    for (const from of SUPPLY_ACCOUNT_STATES)
      for (const to of SUPPLY_ACCOUNT_STATES.filter((state) => state !== from)) {
        await force(from);
        const result = i.directory.transition(id, to, review);
        if (allowed[from].split(' ').includes(to)) {
          expect(await result, `${from} -> ${to}`).toEqual({ changed: true, from });
          taken += 1;
        } else {
          await expect(result, `${from} -> ${to}`).rejects.toMatchObject({
            code: 'SUPPLY_ACTION_REFUSED',
          });
          expect((await get(id)).state).toBe(from);
        }
      }
    const events = await i.t.db.supplyAccountEvent.count({
      where: { accountId: id, reason: review.reason },
    });
    expect(events).toBe(taken);

    // Archiving has its own action, possible once from every other state. (The loop above shows that
    // `transition` never archives and that nothing leaves ARCHIVED.)
    for (const from of SUPPLY_ACCOUNT_STATES) {
      await force(from);
      const body = { reason: 'archive check' };
      if (from === 'ARCHIVED') {
        const refusal = await i.fails(409, 'POST', `/accounts/${id}/archive`, body);
        expect(refusal.details?.reason?.code).toBe('ACCOUNT_ARCHIVED');
      } else {
        const archived = await i.ok('POST', `/accounts/${id}/archive`, body);
        expect(archived, from).toMatchObject({ state: 'ARCHIVED', routingEnabled: false });
      }
    }

    // Over HTTP an operator cannot pretend a measurement.
    await force('ACTIVE');
    for (const to of SUPPLY_ACCOUNT_STATES.filter(
      (s) => !(OPERATOR_TARGETS as readonly string[]).includes(s),
    ))
      await i.fails(409, 'POST', `/accounts/${id}/transition`, { to, reason: 'pretend' });
  });

  it('warns, expires and archives on a controlled clock, and keeps the history', async () => {
    const mine = `agreementId=${agreements[1].id}`;
    const active = idsWhere((n) => n >= 26 && n <= 35);
    for (const id of active) {
      await i.ok('PUT', `/accounts/${id}/credential`, apiKey());
      await i.ok('POST', `/accounts/${id}/verify`);
      await i.ok('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'test one' });
      await i.ok('POST', `/accounts/${id}/routing`, { enabled: true });
    }
    expect(await found(`${mine}&state=ACTIVE&routingEnabled=true`)).toEqual(active);
    const expiry = i.t.app.get(ExpiryService);
    await expiry.run();
    const short = idsWhere((n) => n === 30 || n === 35);
    expect(await found(`${mine}&state=EXPIRING`)).toEqual(short);

    await i.advance(6 * DAY);
    await expiry.run();
    expect(await found(`${mine}&state=EXPIRED`)).toEqual(short);
    expect(await found(`${mine}&state=ACTIVE`)).toEqual(active.filter((id) => !short.includes(id)));

    const [gone, renewed] = short as [string, string];
    const { startsAt: _start, ...period } = {
      startsAt: '',
      endsAt: i.at(30 * DAY),
      purchasedAt: i.at(-1000),
      currency: 'USD',
      price: '25',
    };
    await i.ok('POST', `/accounts/${renewed}/renewals`, period);
    await i.ok('POST', `/accounts/${renewed}/transition`, { to: 'READY', reason: 'renewed' });
    await i.ok('POST', `/accounts/${renewed}/transition`, { to: 'ACTIVE', reason: 'renewed' });

    await i.ok('POST', `/accounts/${gone}/archive`, { reason: 'not renewed' });
    expect(await found(mine)).toHaveLength(24);
    expect(await found(`${mine}&includeArchived=true`)).toHaveLength(25);
    expect(await found(`${mine}&state=ARCHIVED`)).toEqual([gone]);
    expect(await i.ok<SupplyTermDto[]>('GET', `/accounts/${gone}/terms`)).toHaveLength(1);
    expect(await i.ok<SupplyExpenseDto[]>('GET', `/expenses?accountId=${gone}`)).toHaveLength(2);
    const events = await i.ok<SupplyAccountEventDto[]>('GET', `/accounts/${gone}/events`);
    expect(events.map((e) => e.toState).reverse()).toEqual([
      'PENDING_SETUP',
      'PENDING_VERIFICATION',
      'READY',
      'ACTIVE',
      'EXPIRING',
      'EXPIRED',
      'ARCHIVED',
    ]);
  });
});
