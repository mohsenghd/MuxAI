// Threshold alerts: once per threshold and funding cycle, delivered from an outbox.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BILLING_JOBS } from '../../../src/domains/billing/jobs/billing-jobs.ts';
import {
  authorizeInput,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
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

const notices = (kind: string) =>
  h.fakes.notifications.filter((n) => n.workspaceId === ws && n.kind === kind);
/** Run the job and list the percentages announced for the workspace so far. */
async function announced(kind = 'wallet.low_balance') {
  await h.runJob(BILLING_JOBS.deliverAlerts);
  return notices(kind).map((n) => n.params?.thresholdPercent);
}

describe('low balance', () => {
  it('is announced once at 70, 90 and 100 percent, to the admins and on the event bus', async () => {
    await spend(h, ws, modelId, 699);
    expect(await announced()).toEqual([]);
    await spend(h, ws, modelId, 1);
    expect(await announced()).toEqual([70]);
    await spend(h, ws, modelId, 100);
    expect(await announced()).toEqual([70]);
    await spend(h, ws, modelId, 100);
    expect(await announced()).toEqual([70, 90]);
    await spend(h, ws, modelId, 100);
    expect(await announced()).toEqual([70, 90, 100]);
    expect(notices('wallet.low_balance')[0]).toMatchObject({
      userId: null,
      params: { totalUsd: usd('10'), usedUsd: usd('7'), remainingUsd: usd('3') },
    });
    const events = h.fakes.events.filter(
      (e) => e.type === 'wallet.low_balance' && e.workspaceId === ws,
    );
    expect(events.map((e) => 'thresholdPercent' in e && e.thresholdPercent)).toEqual([70, 90, 100]);
  });

  it('announces only the highest of several thresholds crossed at once', async () => {
    await spend(h, ws, modelId, 950);
    expect(await announced()).toEqual([90]);
  });

  it('starts again after a top-up, measured from the new credit', async () => {
    await spend(h, ws, modelId, 800); // 2 left
    await fund(h, ws, 800); // 10 left
    await spend(h, ws, modelId, 600);
    expect((await announced()).toSorted()).toEqual([70]);
    await spend(h, ws, modelId, 100);
    expect(await announced()).toEqual([70, 70]);
  });

  it('ignores holds, and a refund is not new funding', async () => {
    const hold = await h.billing.authorize(authorizeInput(ws, modelId, cents(1_000)));
    expect(await announced()).toEqual([]);
    await h.billing.release(hold.reservationId, 'test');
    expect(await announced()).toEqual([]);
    const usage = await spend(h, ws, modelId, 700);
    const refund = await call(
      h,
      operator,
      'POST',
      `/api/admin/billing/usage/${usage.usageRecordId}/refund`,
      { amount: usd('5'), reason: 'bad answer', idempotencyKey: id('refund') },
    );
    expect(refund.status, refund.body).toBe(201);
    await spend(h, ws, modelId, 500);
    expect(await announced()).toEqual([70]);
  });

  it('is written once by parallel settlements', async () => {
    await Promise.all(Array.from({ length: 10 }, () => spend(h, ws, modelId, 75)));
    expect(await announced()).toEqual([70]);
  });

  it('keeps an alert until it is delivered, under a stable key', async () => {
    await spend(h, ws, modelId, 700);
    h.fakes.notificationFails = true;
    try {
      expect(await announced()).toEqual([]);
    } finally {
      h.fakes.notificationFails = false;
    }
    expect(await announced()).toEqual([70]);
    expect(await announced()).toEqual([70]);
    const alert = await h.prisma.billingAlert.findFirstOrThrow({ where: { workspaceId: ws } });
    expect(notices('wallet.low_balance')[0]?.dedupeKey).toBe(`billing-alert:${alert.id}`);
    expect(alert.deliveredAt).toEqual(NOW);
  });
});

describe('budget thresholds', () => {
  it('are announced per scope, and again in the next period', async () => {
    const ann = { principal: session(ws, { userId: 'ann', role: 'MEMBER' }) };
    const put = (path: string, limit: string, period: string) =>
      call(h, session(ws), 'PUT', `/api/billing/budgets/${path}`, { limit: usd(limit), period });
    await put('members/ann', '1', 'MONTHLY');
    await put('workspace', '4', 'NONE');
    h.fakes.keyLimits.set(`key_${ws}`, 2n * USD);
    await spend(h, ws, modelId, 70, ann);
    expect(await announced('budget.threshold')).toEqual([70, 70]);
    // The admins and the member; both under one key, so an admin who is ann gets it once.
    expect(notices('budget.threshold')).toMatchObject([
      { userId: null, params: { scope: 'member', scopeId: 'ann', totalUsd: usd('1') } },
      { userId: 'ann', params: { scope: 'member', scopeId: 'ann', usedUsd: usd('0.7') } },
    ]);
    await spend(h, ws, modelId, 180); // key: 1.80 of 2; workspace: 2.50 of 4
    await announced('budget.threshold');
    expect(notices('budget.threshold').slice(2)).toMatchObject([
      { userId: null, params: { scope: 'api_key', scopeId: `key_${ws}`, thresholdPercent: 90 } },
    ]);
    h.fakes.now = new Date('2027-06-01T00:00:00.000Z');
    await spend(h, ws, modelId, 90, ann); // workspace: 3.40 of 4
    await announced('budget.threshold');
    expect(
      notices('budget.threshold')
        .slice(3)
        .map((n) => [n.params?.scope, n.params?.thresholdPercent, n.userId].join())
        .toSorted(),
    ).toEqual(['member,90,', 'member,90,ann', 'workspace,70,']);
    expect(await announced()).toEqual([]); // the wallet still holds most of its credit
  });
});
