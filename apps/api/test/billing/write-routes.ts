// Every kind of write on the billing routes, as requests that succeed. Shared by the suites that send
// them under a condition: the second factor, a pool of one connection.
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  BILLING_PORT,
  emptyUsage,
  type AdminPlanDto,
  type BillingPort,
  type SessionPrincipal,
} from '@muxai/contracts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { PlansService } from '../../src/domains/billing/subscriptions/plans.service.ts';
import { SubscriptionsService } from '../../src/domains/billing/subscriptions/subscriptions.service.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';
import { attempt, authorizeInput, cents, DOLLAR_PRICES, providerUsage, usd } from './harness.ts';

export type Request = [method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object];
export type Actors = { operator: SessionPrincipal; reseller: SessionPrincipal };

/** The one user of these tests is an operator and the admin of a reseller workspace. */
export function actors(userId: string, workspaceId: string): Actors {
  const reseller: SessionPrincipal = {
    kind: 'session',
    userId,
    sessionId: 'test',
    workspaceId,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: true,
  };
  return { reseller, operator: { ...reseller, isPlatformOperator: true } };
}
export const send = async (session: SessionClient, [method, path, body]: Request) => {
  const res = await session.request(method, path, body);
  const { error } = res.body ? res.json<{ error?: { code: string } }>() : {};
  return { status: res.statusCode, code: error?.code };
};
export const works = async (session: SessionClient, requests: Request[]) => {
  for (const request of requests) {
    const { status, code } = await send(session, request);
    expect([200, 201, 204], `${request[0]} ${request[1]}: ${String(code)}`).toContain(status);
  }
};

/** Requests about a model that is sold at `DOLLAR_PRICES`. */
export function billingWrites(t: TestApp, modelId: string) {
  const service = <T>(type: new (...args: never[]) => T): T => t.app.get<T>(type);

  async function plain() {
    const actor = await createUser(t, { isPlatformOperator: true });
    const workspaceId = await createWorkspaceWith(t, actor);
    await t.db.workspace.update({ where: { id: workspaceId }, data: { isReseller: true } });
    return { session: await login(t, actor), ...actors(actor.userId, workspaceId) };
  }
  const planInput = () => ({
    name: `Team ${randomUUID()}`,
    description: '',
    monthlyPrice: usd('12'),
    annualPrice: null,
    seatCount: 1,
    allowancePerSeat: usd('1'),
    allowedModels: [modelId],
    tools: [],
    rateLimits: [],
    renewalRule: 'MANUAL' as const,
    apiCreditGrant: usd('0'),
  });
  const createPlan = ({ operator }: Actors): Promise<AdminPlanDto> =>
    service(PlansService).create(operator, planInput());
  async function submitted(who: SessionPrincipal): Promise<string> {
    const { id } = await service(PaymentsService).create(who, {
      purpose: 'TOPUP',
      amountToman: '30000000',
    });
    await service(PaymentsService).submit(who, id, `ref-${randomUUID()}`);
    return id;
  }
  async function subscribed({ operator, reseller }: Actors) {
    const plan = await createPlan({ operator, reseller });
    const { subscriptionId, payment } = await service(SubscriptionsService).checkout(reseller, {
      planId: plan.id,
      interval: 'MONTHLY',
    });
    await service(PaymentsService).submit(reseller, payment.id, `ref-${randomUUID()}`);
    await service(PaymentsService).approve(operator, payment.id);
    return subscriptionId;
  }
  /** One request of a dollar in the wallet; without an answer of the supplier it stays a hold. */
  async function served(principal: SessionPrincipal, answered: boolean) {
    const billing = t.app.get<BillingPort>(BILLING_PORT);
    const input = authorizeInput(principal.workspaceId, modelId, cents(100), { principal });
    const { reservationId } = await billing.authorize(input);
    const usage = answered ? providerUsage({ outputTokens: cents(100) }) : emptyUsage('unknown');
    await billing.settle({
      reservationId,
      usage,
      outcome: answered ? 'completed' : 'failed',
      attempts: [
        answered
          ? attempt({ usage, landedUnitCosts: null })
          : attempt({ result: 'timeout', usage: null }),
      ],
    });
    if (!answered) return reservationId;
    const { requestId } = input;
    return (await t.db.usageRecord.findFirstOrThrow({ where: { requestId } })).id;
  }

  const HOLDS = '/api/admin/billing/reconciliation/holds';
  const USAGE = '/api/admin/billing/reconciliation/usage';
  const SETTINGS = '/api/admin/billing/settings';
  const PRICING = '/api/admin/pricing';

  /** Credit, payments due and charges. The other routes of this class: supply/economics. */
  async function money(who: Actors): Promise<Request[]> {
    const { workspaceId } = who.reseller;
    await service(PaymentsService).approve(who.operator, await submitted(who.reseller));
    const customer = await createWorkspaceWith(t, await createUser(t));
    await t.db.workspace.update({
      where: { id: customer },
      data: { resellerWorkspaceId: workspaceId },
    });
    const closing = { supplierCost: '0.5', reason: 'supplier console' };
    return [
      [
        'POST',
        `${HOLDS}/${await served(who.reseller, false)}/resolve`,
        { action: 'release', ...closing },
      ],
      ['POST', `${USAGE}/${await served(who.reseller, true)}/resolve`, closing],
      [
        'POST',
        '/api/reseller/credit/transfers',
        { customerWorkspaceId: customer, amount: '1', idempotencyKey: randomUUID() },
      ],
      ['POST', '/api/subscriptions', { planId: (await createPlan(who)).id, interval: 'MONTHLY' }],
      ['POST', `/api/subscriptions/${await subscribed(who)}/renew`, {}],
    ];
  }

  /** What a request or a plan costs from now on. */
  async function terms(who: Actors): Promise<Request[]> {
    const { workspaceId } = who.reseller;
    const list = { scope: 'WORKSPACE' as const, workspaceId };
    await service(PricingService).publish(who.operator, list, {
      modelId,
      prices: DOLLAR_PRICES,
      targetMarginBps: null,
    });
    const prices = { input: '2', cachedInput: '2', cacheWrite: '2', output: '2' };
    const plan = await createPlan(who);
    return [
      ['POST', PRICING, { scope: 'PUBLIC', modelId, prices }],
      ['POST', `${PRICING}/withdraw`, { ...list, modelId }],
      ['PUT', `${PRICING}/models/${modelId}/margin`, { targetMarginBps: 2_500 }],
      ['POST', `${PRICING}/volume-discounts`, { workspaceId, tiers: [] }],
      ['POST', '/api/admin/plans', planInput()],
      ['PUT', `/api/admin/plans/${plan.id}`, { ...planInput(), monthlyPrice: usd('13') }],
      ['POST', `/api/admin/plans/${plan.id}/status`, { active: true }],
      ['PATCH', SETTINGS, { tomanPerUsd: '300000' }],
      ['PATCH', SETTINGS, { exchangeRate: { validHours: 100 } }],
      ['PATCH', SETTINGS, { taxBps: 1_000 }],
      ['PATCH', SETTINGS, { defaultTargetMarginBps: 2_000 }],
      // One harmless setting beside it does not hide it.
      ['PATCH', SETTINGS, { alerts: { marginWarningBps: 900 }, taxBps: 1_000 }],
    ];
  }

  /** Stops something, asks for something, or only limits it. */
  async function rest(who: Actors): Promise<Request[]> {
    const { workspaceId } = who.reseller;
    const member = await addMember(t, workspaceId);
    const [ended, kept] = [await subscribed(who), await subscribed(who)];
    const seat = await t.db.subscriptionSeat.findFirstOrThrow({ where: { subscriptionId: kept } });
    const seatUrl = `/api/subscriptions/${kept}/seats/${seat.id}`;
    const draft = await service(PaymentsService).create(who.reseller, {
      purpose: 'TOPUP',
      amountToman: '3000000',
    });
    const [workspace, own] = ['workspace', `members/${member.userId}`].map(
      (path) => `/api/billing/budgets/${path}`,
    ) as [string, string];
    const amount = { limit: '5', period: 'MONTHLY' };
    return [
      [
        'POST',
        `/api/admin/payments/${await submitted(who.reseller)}/reject`,
        { reason: 'not received' },
      ],
      ['POST', `/api/admin/subscriptions/${ended}/cancel`, { reason: 'asked for' }],
      ['POST', `/api/admin/plans/${(await createPlan(who)).id}/status`, { active: false }],
      ['PATCH', SETTINGS, { alerts: { marginWarningBps: 1_000 } }],
      [
        'PATCH',
        SETTINGS,
        { seller: { address: 'Synthetic street 1' }, reservationTtlSeconds: 600 },
      ],
      ['POST', '/api/billing/payments', { purpose: 'TOPUP', amountToman: '3000000' }],
      [
        'POST',
        `/api/billing/payments/${draft.id}/submit`,
        { bankReference: `ref-${randomUUID()}` },
      ],
      ['PUT', workspace, amount],
      ['DELETE', workspace],
      ['PUT', own, amount],
      ['DELETE', own],
      ['POST', `${seatUrl}/assign`, { userId: member.userId }],
      ['POST', `${seatUrl}/unassign`],
      ['POST', `/api/subscriptions/${kept}/cancel`],
    ];
  }

  return { plain, createPlan, money, terms, rest };
}
