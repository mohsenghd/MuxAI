// The database may end any transaction in favour of another one. `CONCURRENT_CHANGE` then says
// "nothing was changed, try again", so for every write of every kind of request two things must
// hold: nothing was committed when it is answered, and the repeat does the work once.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SupplyImportResultDto } from '@muxai/contracts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { DOLLAR_PRICES } from '../../billing/harness.ts';
import { keepSharedState } from '../../billing/shared-state.ts';
import { billingWrites, type Actors, type Request } from '../../billing/write-routes.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  publicPost,
  tokenOf,
  uniqueEmail,
  type SessionClient,
} from '../../identity/helpers.ts';
import { WriteFaults } from './faults.ts';
import { codeOf, sweepOne, sweepRequests, type Call } from './sweep.ts';
import { at, MODEL, World, type Customer } from './world.ts';

let w: World;
let faults: WriteFaults;
let restore: () => Promise<void>;
let modelId: string;
beforeAll(async () => {
  w = await World.start();
  restore = await keepSharedState(w.t.db);
  modelId = `model_${randomUUID()}`;
  await w.t.app.get(PricingService).publishPublicPrice(null, { modelId, prices: DOLLAR_PRICES });
  faults = await WriteFaults.open(w.t.env.DATABASE_URL);
}, 60_000);
afterEach(() => w.retireAll());
afterAll(async () => {
  await faults.close();
  await restore();
  await w.stop();
});

const sweep = (name: string, call: Call) => sweepOne(faults, name, call);
const sweepAll = (session: SessionClient, requests: Request[]) =>
  sweepRequests(faults, session, requests);
const money = () => w.t.db.ledgerTransaction.count();

describe('money', () => {
  let writes: ReturnType<typeof billingWrites>;
  let who: Actors;
  let session: SessionClient;
  beforeAll(async () => {
    writes = billingWrites(w.t, modelId);
    ({ session, ...who } = await writes.plain());
  });

  it('payments, holds, usage, transfers, subscriptions, prices, plans and budgets', async () => {
    const requests = [
      ...(await writes.money(who)),
      ...(await writes.terms(who)),
      ...(await writes.rest(who)),
    ];
    const { wrong, writes: tried } = await sweepAll(session, requests);
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(requests.length);
  }, 180_000);

  it('approvals and corrections: the repeat after each conflict books once, one more repeat nothing', async () => {
    const { workspaceId } = who.reseller;
    const ok = async (method: Request[0], path: string, body?: object) => {
      const res = await session.request(method, path, body);
      expect(res.statusCode, `${path}: ${res.body}`).toBeLessThan(300);
      return res.json<{ data: { id: string } }>().data;
    };
    const paid = async (): Promise<string> => {
      const { id } = await ok('POST', '/api/billing/payments', {
        purpose: 'TOPUP',
        amountToman: '3000000',
      });
      await ok('POST', `/api/billing/payments/${id}/submit`, {
        bankReference: `ref-${randomUUID()}`,
      });
      return id;
    };
    const plan = await writes.createPlan(who);
    const checkout = await session.request('POST', '/api/subscriptions', {
      planId: plan.id,
      interval: 'MONTHLY',
    });
    expect(checkout.statusCode, checkout.body).toBeLessThan(300);
    const due = await w.t.db.payment.findFirstOrThrow({
      where: { workspaceId, purpose: 'SUBSCRIPTION', status: 'REQUESTED' },
      orderBy: { createdAt: 'desc' },
    });
    await ok('POST', `/api/billing/payments/${due.id}/submit`, {
      bankReference: `ref-${randomUUID()}`,
    });
    const [approved, refunded] = [await paid(), await paid()];
    await ok('POST', `/api/admin/payments/${refunded}/approve`);
    const granted = await ok('POST', '/api/admin/billing/grants', {
      workspaceId,
      kind: 'PROMO',
      amount: '2',
      expiresAt: null,
      idempotencyKey: randomUUID(),
    });
    const reason = 'the bank corrected it';
    const key = () => ({ idempotencyKey: randomUUID() });
    const adjust = (direction: string) => ({
      workspaceId,
      direction,
      amount: '1',
      reason,
      ...key(),
    });
    const requests: Request[] = [
      ['POST', `/api/admin/payments/${approved}/approve`],
      ['POST', `/api/admin/payments/${due.id}/approve`],
      ['POST', `/api/admin/payments/${refunded}/refund`, { amount: '1', reason, ...key() }],
      [
        'POST',
        '/api/admin/billing/grants',
        { workspaceId, kind: 'PROMO', amount: '3', expiresAt: null, ...key() },
      ],
      ['POST', '/api/admin/billing/adjustments', { ...adjust('CREDIT'), lotKind: 'PROMO' }],
      ['POST', '/api/admin/billing/adjustments', { ...adjust('DEBIT') }],
      [
        'POST',
        '/api/admin/billing/reversals',
        { transactionId: granted.id, amount: '1', reason, ...key() },
      ],
    ];
    for (const request of requests) {
      const [method, path, body] = request;
      const before = await money();
      const { wrong, writes: tried } = await sweepAll(session, [request]);
      expect({ path, wrong }).toEqual({ path, wrong: [] });
      expect(tried, path).toBeGreaterThan(1);
      const booked = await money();
      expect(booked, path).toBeGreaterThan(before);
      expect((await session.request(method, path, body)).statusCode, path).toBeLessThan(300);
      expect(await money(), path).toBe(booked);
    }
    await w.expectClosedBooks({ workspaceId: 'nobody' }, []);
  }, 180_000);
});

it('people: invitations, members, keys, customers and deletions', async () => {
  const { t } = w;
  const admin = await createUser(t);
  const workspaceId = await createWorkspaceWith(t, admin);
  await t.db.workspace.update({ where: { id: workspaceId }, data: { isReseller: true } });
  const session = await login(t, admin);
  const [member, leaving] = [await addMember(t, workspaceId), await addMember(t, workspaceId)];
  const current = '/api/workspaces/current';
  const { wrong } = await sweepAll(session, [
    ['POST', `${current}/invitations`, { email: uniqueEmail(), role: 'MEMBER' }],
    ['PATCH', `${current}/members/${member.userId}`, { role: 'ADMIN' }],
    ['POST', `${current}/members/${member.userId}/suspend`],
    ['POST', `${current}/members/${member.userId}/reactivate`],
    ['DELETE', `${current}/members/${leaving.userId}`],
    ['POST', `${current}/api-keys`, { name: 'swept' }],
    ['PATCH', '/api/me', { name: 'Swept' }],
    ['POST', '/api/reseller/customers', { name: 'Swept', adminEmail: uniqueEmail() }],
  ]);

  const invite = async (email: string) => {
    const res = await session.request('POST', `${current}/invitations`, { email, role: 'MEMBER' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return tokenOf(res.json<{ data: { inviteUrl: string | null } }>().data.inviteUrl);
  };
  const stranger = await invite(uniqueEmail());
  const accepted = await sweep('POST /api/public/invitations/accept', () =>
    publicPost(t, '/api/public/invitations/accept', {
      token: stranger,
      name: 'New',
      password: `pw-${randomUUID()}`,
    }),
  );
  const known = await createUser(t);
  await createWorkspaceWith(t, known);
  const knownSession = await login(t, known);
  const token = await invite(known.email);
  const joined = await sweep('POST /api/me/invitations/accept', () =>
    knownSession.request('POST', '/api/me/invitations/accept', { token }),
  );

  const doomed = await createUser(t);
  const doomedWorkspace = await createWorkspaceWith(t, doomed);
  const { name } = await t.db.workspace.findUniqueOrThrow({ where: { id: doomedWorkspace } });
  const asked = await sweepAll(await login(t, doomed), [
    ['POST', `${current}/deletion`, { confirmName: name }],
  ]);
  const moved = await createWorkspaceWith(t, await createUser(t));
  const gone = await sweepAll(w.operator, [
    ['POST', '/api/admin/workspaces', { name: 'Swept', adminEmail: uniqueEmail() }],
    ['POST', `/api/admin/workspaces/${moved}/suspend`],
    ['POST', `/api/admin/workspaces/${moved}/reactivate`],
    ['POST', `/api/admin/workspaces/${moved}/link-reseller`, { resellerWorkspaceId: workspaceId }],
    ['POST', `/api/admin/users/${member.userId}/operator`, { enabled: true }],
    ['POST', `/api/admin/providers/${w.providerId}/credit-purchases`, { amount: '1' }],
    [
      'POST',
      `/api/admin/workspaces/${doomedWorkspace}/delete`,
      { confirmName: name, acknowledgeCredit: true },
    ],
    ['POST', `/api/admin/users/${doomed.userId}/delete`, { confirmEmail: doomed.email }],
  ]);
  expect([wrong, accepted.wrong, joined.wrong, asked.wrong, gone.wrong].flat()).toEqual([]);
}, 180_000);

describe('supply', () => {
  let customer: Customer;
  beforeAll(async () => {
    customer = await w.customer();
  });
  const path = (rest: string) => `/api/admin/supply${rest}`;

  it('renewals, rates, expenses, holds, structure and terms', async () => {
    const { accounts, agreementId, poolId } = await w.supply(customer, 1);
    const [id] = accounts as [string];
    const [term] = await w.t.db.supplyTerm.findMany({ where: { accountId: id } });
    const group = await w.ok('POST', '/quota-groups', { agreementId, name: randomUUID() });
    const { id: holdId } = await w.ok('POST', '/holds', {
      scope: 'ACCOUNT',
      scopeId: id,
      detail: 'they called',
    });
    const { wrong } = await sweepAll(w.operator, [
      [
        'POST',
        path(`/accounts/${id}/renewals`),
        {
          endsAt: at(120),
          purchasedAt: at(-1),
          currency: 'USD',
          price: '25',
        },
      ],
      [
        'POST',
        path('/cost-rates'),
        {
          accountId: id,
          termId: term!.id,
          allowance: '900000000',
          allowanceUnit: 'TOKENS_TOTAL',
          targetUtilizationBps: 8_000,
        },
      ],
      ['POST', path(`/holds/${holdId}/lift`), { reason: 'reviewed with them' }],
      [
        'PATCH',
        path(`/accounts/${id}`),
        { quotaGroupId: group.id, supplierAccountReference: `r-${randomUUID()}` },
      ],
      ['PATCH', path(`/pools/${poolId}`), { name: `Swept ${randomUUID()}` }],
      ['POST', path('/holds'), { scope: 'QUOTA_GROUP', scopeId: group.id, detail: 'they called' }],
      ['POST', path(`/agreements/${agreementId}/suspend`), { reason: 'read again' }],
    ]);
    expect(wrong).toEqual([]);
    expect(await w.t.db.supplyTerm.count({ where: { accountId: id } })).toBe(2);
  }, 120_000);

  it('a file and a bulk action say per row what happened, and the repeat completes them', async () => {
    const agreementId = await w.agreement(await w.supplierId());
    const references = [1, 2, 3].map((n) => `row-${n}-${randomUUID().slice(0, 8)}`);
    const header = 'supplierAccountReference,displayName,agreementId,providerId,supplyType';
    const csv = `${header}\n${references
      .map((r) => `${r},Row,${agreementId},${w.providerId},SUBSCRIPTION_CAPACITY`)
      .join('\n')}\n`;
    const stored = () =>
      w.t.db.supplyAccount.count({ where: { supplierAccountReference: { in: references } } });
    const upload = () => w.raw('POST', '/accounts/import', { csv, dryRun: false });
    let partial = 0;
    const lied: string[] = [];
    for (let nth = 1; nth < 60; nth += 1) {
      const before = await stored();
      const { result, failedAt, committed } = await faults.during(nth, upload);
      if (result.statusCode >= 300) {
        expect([result.statusCode, codeOf(result)]).toEqual([409, 'CONCURRENT_CHANGE']);
        // "Nothing was changed" is what this answer says.
        if (committed.length > 0) lied.push(`write ${nth} (${failedAt}) after ${committed.join()}`);
        continue;
      }
      const { rows } = result.json<{ data: SupplyImportResultDto }>().data;
      // What the answer says of each row is what is stored; nothing else is.
      const added = rows.filter((row) => row.ok && row.accountId).length;
      expect(await stored(), `write ${nth} at ${failedAt}`).toBeGreaterThanOrEqual(
        Math.max(before, added),
      );
      for (const row of rows.filter(({ ok }) => !ok))
        expect([
          'CONCURRENT_CHANGE',
          'SUPPLIER_ACCOUNT_EXISTS',
          'SUPPLY_ACCOUNT_EXISTS',
          'CONFLICT',
        ]).toContain(row.code);
      if (rows.some(({ code }) => code === 'CONCURRENT_CHANGE')) partial += 1;
      if (!failedAt) break;
    }
    expect(partial).toBeGreaterThan(0);
    expect(await stored()).toBe(3);
    expect(lied).toEqual([]);
  }, 120_000);
});

describe('requests that reach the supplier', () => {
  it('Studio: a conflict is told only while nothing was sent, and nobody pays twice', async () => {
    const customer = await w.customer({ seats: true });
    const { accounts } = await w.supply(customer, 1, { quota: [{ allowance: '10000' }] });
    const created = await customer.member.request('POST', '/api/studio/conversations', {
      model: MODEL,
    });
    const { id } = created.json<{ data: { id: string } }>().data;
    const calls: Record<string, Call> = {
      conversation: () =>
        customer.member.request('POST', `/api/studio/conversations/${id}/messages`, {
          text: 'Hello',
        }),
      playground: () =>
        customer.admin.request('POST', '/api/studio/playground/run', {
          model: MODEL,
          messages: [{ role: 'user', content: 'Hello' }],
          maxOutputTokens: 60,
        }),
    };
    const wrong: string[] = [];
    for (const [name, call] of Object.entries(calls)) {
      let through = false;
      for (let nth = 1; nth < 80 && !through; nth += 1) {
        const before = await w.accepted(accounts);
        const { result, failedAt } = await faults.during(nth, call);
        const sent = (await w.accepted(accounts)) - before;
        const what = `${name}, write ${nth} (${failedAt}): ${result.statusCode}, sent ${sent}`;
        if (result.body.includes('CONCURRENT_CHANGE') && sent > 0) wrong.push(what);
        if (sent > 1) wrong.push(what);
        if (result.statusCode === 500) wrong.push(`${what} ${result.body}`);
        through = failedAt === null;
      }
      expect(through, name).toBe(true);
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it('the API: whatever write fails, an answer means one contact, one reservation, one charge', async () => {
    const customer = await w.customer();
    const { accounts } = await w.supply(customer, 2, { quota: [{ allowance: '10000' }] });
    const wrong: string[] = [];
    const seen: Record<string, number> = {};
    let through = false;
    for (let nth = 1; nth < 80 && !through; nth += 1) {
      const before = await w.accepted(accounts);
      const { result, failedAt } = await faults.during(nth, () => w.chat(customer));
      const sent = (await w.accepted(accounts)) - before;
      const requestId = String(result.headers['x-request-id']);
      const reserved = await w.t.db.supplyCapacityReservation.count({
        where: { requestId, dispatchedAt: { not: null } },
      });
      const what = `write ${nth} (${failedAt}): ${result.statusCode}, sent ${sent}, reserved ${reserved}`;
      seen[result.statusCode] = (seen[result.statusCode] ?? 0) + 1;
      if (sent > 1 || reserved < sent || result.body.includes('CONCURRENT_CHANGE'))
        wrong.push(what);
      if (result.statusCode === 200 && (sent !== 1 || reserved !== 1)) wrong.push(what);
      through = failedAt === null;
    }
    expect({ wrong, through }, JSON.stringify(seen)).toEqual({ wrong: [], through: true });
    // Whatever could not be finished at once is finished by the sweepers.
    await w.advance(3_600_000);
    await w.sweep();
    const answered = seen[200] ?? 0;
    const paid = await w.t.db.usageRecord.count({
      where: { workspaceId: customer.workspaceId, charged: { gt: 0n } },
    });
    expect(paid).toBeLessThanOrEqual(await w.accepted(accounts));
    expect(answered).toBeGreaterThan(1);
    await w.expectClosedBooks(customer, accounts);
  }, 120_000);

  it.each(['supply_capacity_reservations', 'supply_capacity_scope_states'])(
    'a reservation that the database ends at %s: another source serves, with its own',
    async (table) => {
      const customer = await w.customer();
      const { accounts } = await w.supply(customer, 2, { quota: [{ allowance: '10000' }] });
      // The counters of both accounts exist, so the next request writes them once per attempt.
      for (let i = 0; i < 4; i += 1) expect((await w.chat(customer)).statusCode).toBe(200);
      for (let round = 0; round < 5; round += 1) {
        const before = await w.accepted(accounts);
        const { result, failedAt } = await faults.during(1, () => w.chat(customer), table);
        expect([failedAt, result.statusCode, result.body]).toEqual([table, 200, expect.anything()]);
        expect((await w.accepted(accounts)) - before).toBe(1);
        const requestId = String(result.headers['x-request-id']);
        const booked = await w.reservations(accounts);
        const mine = booked.filter((row) => row.requestId === requestId);
        expect(mine.map(({ state, dispatchedAt }) => [state, dispatchedAt !== null])).toEqual([
          ['SETTLED', true],
        ]);
        const attempts = await w.t.db.gatewayAttempt.findMany({ where: { requestId } });
        expect(attempts.filter((a) => a.reachedProvider).map((a) => a.supplyAccountId)).toEqual([
          mine[0]!.accountId,
        ]);
        expect(await w.t.db.usageRecord.count({ where: { requestId, charged: { gt: 0n } } })).toBe(
          1,
        );
      }
      await w.expectClosedBooks(customer, accounts);

      // With no other source the customer gets nothing and pays nothing.
      const alone = await w.customer();
      const single = await w.supply(alone, 1, { quota: [{ allowance: '10000' }] });
      const { result } = await faults.during(1, () => w.chat(alone), table);
      expect([result.statusCode, await w.accepted(single.accounts)]).toEqual([503, 0]);
      expect(
        await w.t.db.usageRecord.count({
          where: { workspaceId: alone.workspaceId, charged: { gt: 0n } },
        }),
      ).toBe(0);
      await w.expectClosedBooks(alone, single.accounts);
    },
    60_000,
  );
});
