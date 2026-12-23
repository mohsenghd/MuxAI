// Deleting a workspace closes its wallet without moving money.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AdminPlanDto, ClosedWalletDto, SubscriptionCheckoutDto } from '@muxai/contracts';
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
  startHarness,
  usd,
  USD,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
let ws: string;
const DELETED = { code: 'WORKSPACE_SUSPENDED', details: { deleted: true } };

beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
});
beforeEach(() => {
  ws = id('ws');
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

/** What the event bus does. The directory still says ACTIVE, so only the wallet can refuse. */
const deleted = () =>
  h.fakes.subscribers.get('workspace.deleted')?.({
    type: 'workspace.deleted',
    workspaceId: ws,
  } as never);
const listed = async () =>
  (
    await call<ClosedWalletDto[]>(h, operator, 'GET', '/api/admin/billing/closed-wallets')
  ).data.find((row) => row.workspaceId === ws);

describe('deleted workspaces', () => {
  it('settle what is running once, refuse new requests and keep the credit owed', async () => {
    await fund(h, ws, 1_000);
    const input = authorizeInput(ws, modelId, cents(300));
    const [settling, releasing] = [
      await h.billing.authorize(input),
      await h.billing.authorize(authorizeInput(ws, modelId, cents(200))),
    ];
    await Promise.all([deleted(), deleted()]);
    await deleted();
    expect(await balance(h, ws)).toEqual({ available: 5n * USD, reserved: 5n * USD });
    expect(
      h.fakes.audits.filter((a) => a.action === 'wallet.closed' && a.workspaceId === ws),
    ).toHaveLength(1);
    await expect(h.billing.authorize(authorizeInput(ws, modelId, cents(1)))).rejects.toMatchObject(
      DELETED,
    );

    const usage = providerUsage({ outputTokens: cents(100) });
    const settle = () =>
      h.billing.settle({
        reservationId: settling.reservationId,
        usage,
        outcome: 'completed',
        attempts: [attempt({ usage })],
      });
    const results = await Promise.all([settle(), settle()]);
    expect(results.map((r) => r.charged)).toEqual([USD, USD]);
    await h.billing.release(releasing.reservationId, 'test');
    expect(await balance(h, ws)).toEqual({ available: 9n * USD, reserved: 0n });
    expect(await listed()).toMatchObject({ available: '9.000000000', reserved: '0.000000000' });

    const adjusted = await call(h, operator, 'POST', '/api/admin/billing/adjustments', {
      workspaceId: ws,
      direction: 'DEBIT',
      amount: usd('9'),
      reason: 'returned by bank transfer',
      idempotencyKey: id('adjust'),
    });
    expect(adjusted.status, adjusted.body).toBe(201);
    expect(await listed()).toBeUndefined();
    await expectReconciled(h);
  });

  it('refuse top-ups, grants, transfers and approvals, also of earlier payments', async () => {
    const customer = session(ws);
    const payment = await h.payments.create(customer, { purpose: 'TOPUP', amountToman: '3000000' });
    await h.payments.submit(customer, payment.id, id('ref'));
    const reseller = id('reseller');
    h.fakes.resellers.add(reseller);
    h.fakes.resellerOf.set(ws, reseller);
    await fund(h, reseller, 1_000);
    await deleted();
    await expect(
      h.payments.create(customer, { purpose: 'TOPUP', amountToman: '3000000' }),
    ).rejects.toMatchObject(DELETED);
    await expect(h.payments.approve(operator, payment.id)).rejects.toMatchObject(DELETED);
    await expect(
      h.credits.grant(operator, {
        workspaceId: ws,
        kind: 'PROMO',
        amount: USD,
        idempotencyKey: id('grant'),
      }),
    ).rejects.toMatchObject(DELETED);
    await expect(
      h.reseller.transfer(session(reseller, { workspaceIsReseller: true }), {
        customerWorkspaceId: ws,
        amount: usd('1'),
        idempotencyKey: id('transfer'),
      }),
    ).rejects.toMatchObject(DELETED);
    expect(await balance(h, ws)).toEqual({ available: 0n, reserved: 0n });
    expect((await balance(h, reseller)).available).toBe(10n * USD);
    // The operator can still turn the open payment down.
    expect((await h.payments.reject(operator, payment.id, 'deleted')).status).toBe('REJECTED');
  });

  it('lose their subscription, seats and allowance at once', async () => {
    const plan = await call<AdminPlanDto>(h, operator, 'POST', '/api/admin/plans', {
      name: 'Closing plan',
      description: 'One seat',
      monthlyPrice: usd('10'),
      annualPrice: usd('100'),
      seatCount: 1,
      allowancePerSeat: usd('5'),
      allowedModels: [modelId],
      tools: [],
      rateLimits: [],
      renewalRule: 'MANUAL',
      apiCreditGrant: usd('0'),
    });
    expect(plan.status, plan.body).toBe(201);
    const buy = () =>
      call<SubscriptionCheckoutDto>(h, session(ws), 'POST', '/api/subscriptions', {
        planId: plan.data.id,
        interval: 'MONTHLY',
      });
    const { subscription, payment } = (await buy()).data;
    await h.payments.submit(session(ws), payment.id, id('ref'));
    await h.payments.approve(operator, payment.id);
    const active = await h.subscriptions.get(session(ws), subscription.id);
    const ann = session(ws, { userId: 'ann', role: 'MEMBER' });
    await h.subscriptions.assignSeat(session(ws), active.id, active.seats[0]?.id ?? '', 'ann');
    const authorize = () =>
      h.billing.authorize(
        authorizeInput(ws, modelId, cents(100), { funding: 'subscription', principal: ann }),
      );
    const running = await authorize();
    await deleted();
    await expect(authorize()).rejects.toMatchObject({ code: 'NO_ACTIVE_SUBSCRIPTION' });
    const usage = providerUsage({ outputTokens: cents(100) });
    const settled = await h.billing.settle({
      reservationId: running.reservationId,
      usage,
      outcome: 'completed',
      attempts: [attempt({ usage })],
    });
    expect(settled.charged).toBe(USD); // of the allowance; the wallet is untouched
    expect(await balance(h, ws)).toEqual({ available: 0n, reserved: 0n });
    const ended = await h.subscriptions.get(session(ws), subscription.id);
    expect(ended).toMatchObject({ status: 'CANCELLED', seats: [{ user: null }] });
    expect((await buy()).code).toBe('WORKSPACE_SUSPENDED');
  });

  it('report credit per workspace, zero without a wallet', async () => {
    await fund(h, ws, 1_000);
    await h.billing.authorize(authorizeInput(ws, modelId, cents(400)));
    const none = id('ws');
    expect(await h.billing.getWorkspaceCredit([ws, none])).toEqual(
      new Map([
        [ws, { available: 6n * USD, reserved: 4n * USD }],
        [none, { available: 0n, reserved: 0n }],
      ]),
    );
    expect(await h.prisma.walletBalance.count({ where: { workspaceId: none } })).toBe(0);
  });
});
