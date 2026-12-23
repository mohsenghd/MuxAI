// Hard caps at workspace, member and API key scope, enforced inside the reservation.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { formatNanoUsd, type BudgetDto, type BudgetsDto } from '@muxai/contracts';
import {
  attempt,
  authorizeInput,
  balance,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  providerUsage,
  session,
  spend,
  startHarness,
  usd,
  USD,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
let ws: string;
const NOW = new Date('2027-05-20T12:00:00.000Z');

beforeAll(async () => {
  h = await startHarness();
  h.fakes.now = NOW;
  modelId = await pricedModel(h);
});
beforeEach(async () => {
  h.fakes.now = NOW;
  ws = id('ws');
  await fund(h, ws, 1_000);
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

const member = (userId: string) => session(ws, { userId, role: 'MEMBER' });
const asMember = (userId: string) => ({ principal: member(userId) });
const setBudget = (path: string, limit: string, period = 'NONE') =>
  call<BudgetsDto>(h, session(ws), 'PUT', `/api/billing/budgets/${path}`, {
    limit: usd(limit),
    period,
  });
const authorize = (usdCents: number, over = {}) =>
  h.billing.authorize(authorizeInput(ws, modelId, cents(usdCents), over));

describe('budgets', () => {
  it.each([
    ['workspace', 'BUDGET_EXCEEDED'],
    ['member', 'BUDGET_EXCEEDED'],
    ['api_key', 'SPENDING_CAP_REACHED'],
  ])('lets exactly one of two parallel requests through one %s cap', async (scope, code) => {
    if (scope === 'workspace') await setBudget('workspace', '1');
    if (scope === 'member') await setBudget('members/ann', '1');
    if (scope === 'api_key') h.fakes.keyLimits.set(`key_${ws}`, USD);
    const over = scope === 'member' ? asMember('ann') : {};
    const results = await Promise.allSettled([authorize(60, over), authorize(60, over)]);
    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({ code, details: { scope } });
    // The refused request left no hold.
    expect(await balance(h, ws)).toEqual({
      available: (940n * USD) / 100n,
      reserved: (60n * USD) / 100n,
    });
  });

  it('counts holds and charges, gives back the rest and moves no money', async () => {
    const set = await setBudget('members/ann', '2');
    expect(set.data.allocation).toEqual({
      available: '10.000000000',
      allocated: '2.000000000',
      unallocated: '8.000000000',
      overAllocated: false,
    });
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
    await spend(h, ws, modelId, 50, asMember('ann'));
    const hold = await authorize(100, asMember('ann'));
    const own = async () =>
      (await call<BudgetDto | null>(h, member('ann'), 'GET', '/api/billing/budgets/me')).data;
    expect(await own()).toMatchObject({
      consumed: '0.500000000',
      reserved: '1.000000000',
      remaining: '0.500000000',
    });
    await h.billing.release(hold.reservationId, 'test');
    expect(await own()).toMatchObject({ reserved: '0.000000000', remaining: '1.500000000' });
    // Another member and the API key are not limited by ann's budget.
    await authorize(300, asMember('bob'));
    await authorize(300);
    expect((await call(h, member('bob'), 'GET', '/api/billing/budgets/me')).data).toBeNull();
    // Budgets may exceed the wallet; that is shown, never funded.
    const over = await setBudget('members/bob', '100');
    expect(over.data.allocation).toMatchObject({ overAllocated: true, unallocated: '0.000000000' });
    await expect(authorize(500, asMember('bob'))).rejects.toMatchObject({
      code: 'INSUFFICIENT_CREDIT',
    });
  });

  it('resets monthly budgets on the first of the month', async () => {
    await spend(h, ws, modelId, 80, asMember('ann'));
    await setBudget('members/ann', '1', 'MONTHLY'); // includes what was already spent this month
    await expect(authorize(30, asMember('ann'))).rejects.toMatchObject({
      code: 'BUDGET_EXCEEDED',
      details: { scope: 'member', resetAt: '2027-06-01T00:00:00.000Z', remaining: '0.200000000' },
    });
    const pending = await authorize(20, asMember('ann'));
    h.fakes.now = new Date('2027-06-01T00:00:00.000Z');
    // A hold from May still counts until it closes.
    await expect(authorize(90, asMember('ann'))).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await h.billing.release(pending.reservationId, 'test');
    await spend(h, ws, modelId, 100, asMember('ann'));
  });

  it('applies the smallest of all caps, and a cap added later counts earlier key usage', async () => {
    await setBudget('workspace', '5');
    await spend(h, ws, modelId, 100);
    h.fakes.keyLimits.set(`key_${ws}`, (150n * USD) / 100n);
    await expect(authorize(60)).rejects.toMatchObject({ code: 'SPENDING_CAP_REACHED' });
    await authorize(50);
    await expect(authorize(400, asMember('ann'))).rejects.toMatchObject({
      code: 'BUDGET_EXCEEDED',
      details: { scope: 'workspace' },
    });
    const removed = await call<BudgetsDto>(
      h,
      session(ws),
      'DELETE',
      '/api/billing/budgets/workspace',
    );
    expect(removed.data.workspace).toBeNull();
    expect(removed.data.apiKeys).toMatchObject([
      { scopeId: `key_${ws}`, consumed: '1.000000000', reserved: '0.500000000' },
    ]);
    await authorize(400, asMember('ann'));
  });

  it('gets refunded usage back in the same period only', async () => {
    await setBudget('members/ann', '1', 'MONTHLY');
    await setBudget('workspace', '2');
    h.fakes.keyLimits.set(`key_${ws}`, USD);
    const refund = (usageRecordId: string, amount: string) =>
      call(h, operator, 'POST', `/api/admin/billing/usage/${usageRecordId}/refund`, {
        amount: usd(amount),
        reason: 'bad answer',
        idempotencyKey: id('refund'),
      });
    const ann = async () =>
      (await call<BudgetDto>(h, member('ann'), 'GET', '/api/billing/budgets/me')).data;
    const all = async () =>
      (await call<BudgetsDto>(h, session(ws), 'GET', '/api/billing/budgets')).data;

    const usage = await spend(h, ws, modelId, 100, asMember('ann'));
    await expect(authorize(1, asMember('ann'))).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    const done = await refund(usage.usageRecordId, '0.4');
    expect(done.status, done.body).toBe(201);
    expect(await ann()).toMatchObject({ consumed: '0.600000000', remaining: '0.400000000' });
    expect((await all()).workspace).toMatchObject({ consumed: '0.600000000' });
    const byKey = await spend(h, ws, modelId, 40);
    await refund(byKey.usageRecordId, '0.1');
    expect((await all()).apiKeys).toMatchObject([{ consumed: '0.300000000' }]);

    // June: the refund of May's usage does not touch June's budget; the lifetime one it does.
    h.fakes.now = new Date('2027-06-02T00:00:00.000Z');
    await spend(h, ws, modelId, 10, asMember('ann'));
    await refund(usage.usageRecordId, '0.6');
    expect(await ann()).toMatchObject({ consumed: '0.100000000' });
    expect((await all()).workspace).toMatchObject({ consumed: '0.400000000' });
  });

  it('is exceeded only by requests already running, shows it, and then refuses', async () => {
    await setBudget('members/ann', '1');
    const { reservationId } = await authorize(60, asMember('ann'));
    const usage = providerUsage({ outputTokens: cents(130) });
    const settled = await h.billing.settle({
      reservationId,
      usage,
      outcome: 'completed',
      attempts: [attempt({ usage })],
    });
    const own = await call<BudgetDto>(h, member('ann'), 'GET', '/api/billing/budgets/me');
    const over = settled.charged > USD ? settled.charged - USD : 0n;
    expect(own.data).toMatchObject({
      consumed: formatNanoUsd(settled.charged),
      overLimit: formatNanoUsd(over),
    });
    expect(over).toBe((30n * USD) / 100n);
    await expect(authorize(1, asMember('ann'))).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
  });

  it('is managed by admins for active members only', async () => {
    const url = '/api/billing/budgets';
    expect((await call(h, member('ann'), 'GET', url)).status).toBe(403);
    expect(
      (
        await call(h, member('ann'), 'PUT', `${url}/members/ann`, {
          limit: usd('9'),
          period: 'NONE',
        })
      ).status,
    ).toBe(403);
    h.fakes.strangers.add(`${ws}:eve`);
    expect((await setBudget('members/eve', '1')).code).toBe('NOT_A_MEMBER');
    expect((await setBudget('workspace', '-1')).status).toBe(400);
    await setBudget('members/ann', '0');
    await expect(authorize(1, asMember('ann'))).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
  });
});
