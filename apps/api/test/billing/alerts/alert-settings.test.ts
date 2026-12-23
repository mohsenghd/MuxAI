// H5: operators choose when alerts are sent, and the exchange rate expires.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { billingSettingsDtoSchema, type BillingSettingsDto } from '@muxai/contracts';
import { BILLING_JOBS } from '../../../src/domains/billing/jobs/billing-jobs.ts';
import {
  call,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  session,
  spend,
  startHarness,
  usd,
  type Harness,
} from '../harness.ts';

const URL = '/api/admin/billing/settings';
const HOUR = 3_600_000;
const NOW = new Date('2027-08-02T12:00:00.000Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

let h: Harness;
let modelId: string;
let ws: string;

beforeAll(async () => {
  h = await startHarness();
  h.fakes.now = NOW;
  modelId = await pricedModel(h);
});
beforeEach(async () => {
  h.fakes.now = NOW;
  await h.settings.update(null, {
    tomanPerUsd: 300_000n,
    exchangeValidHours: 24,
    exchangeNoticeHours: 4,
    walletAlertPercents: [70, 90, 100],
    budgetAlertPercents: [70, 90, 100],
  });
  ws = id('ws');
  await fund(h, ws, 1_000);
  h.fakes.events.length = 0;
});
afterAll(async () => {
  await h.settings.update(null, {
    tomanPerUsd: 300_000n,
    walletAlertPercents: [70, 90, 100],
    budgetAlertPercents: [70, 90, 100],
  });
  await expectReconciled(h);
  await h.close();
});

const patch = (body: object) => call<BillingSettingsDto>(h, operator, 'PATCH', URL, body);
async function saved(body: object): Promise<BillingSettingsDto> {
  const response = await patch(body);
  expect(response.status, response.body).toBe(200);
  return billingSettingsDtoSchema.parse(response.data);
}
async function announced(kind: string) {
  await h.runJob(BILLING_JOBS.deliverAlerts);
  return h.fakes.notifications
    .filter((n) => n.workspaceId === ws && n.kind === kind)
    .map((n) => n.params?.thresholdPercent);
}

describe('thresholds', () => {
  it('moves the low-balance alert, also in the middle of a funding cycle', async () => {
    await saved({ alerts: { walletUsedPercents: [95, 50, 50] } });
    await spend(h, ws, modelId, 499);
    expect(await announced('wallet.low_balance')).toEqual([]);
    await spend(h, ws, modelId, 1);
    expect(await announced('wallet.low_balance')).toEqual([50]);
    await spend(h, ws, modelId, 400); // 90 percent: no longer a threshold
    expect(await announced('wallet.low_balance')).toEqual([50]);
    await saved({ alerts: { walletUsedPercents: [80] } });
    await spend(h, ws, modelId, 10); // the next charge sees the new one
    expect(await announced('wallet.low_balance')).toEqual([50, 80]);
    const own = h.fakes.events.filter(
      (e) => e.type === 'wallet.low_balance' && e.workspaceId === ws,
    );
    expect(own).toMatchObject([{ thresholdPercent: 50 }, { thresholdPercent: 80 }]);
  });

  it('moves the budget alert and leaves the wallet alert alone', async () => {
    const budget = { limit: usd('2'), period: 'NONE' };
    await call(h, session(ws), 'PUT', '/api/billing/budgets/workspace', budget);
    await saved({ alerts: { budgetUsedPercents: [25] } });
    await spend(h, ws, modelId, 49);
    expect(await announced('budget.threshold')).toEqual([]);
    await spend(h, ws, modelId, 1);
    expect(await announced('budget.threshold')).toEqual([25]);
    await spend(h, ws, modelId, 145); // 97 percent of the budget
    expect(await announced('budget.threshold')).toEqual([25]);
    expect(await announced('wallet.low_balance')).toEqual([]);
  });

  it('stores and audits a change, and refuses values that make no sense', async () => {
    const alerts = { walletUsedPercents: [90, 40], marginWarningBps: 500 };
    const dto = await saved({ alerts });
    expect(dto.alerts).toEqual({
      walletUsedPercents: [40, 90],
      budgetUsedPercents: [70, 90, 100],
      marginWarningBps: 500,
    });
    expect(h.fakes.audits.at(-1)).toMatchObject({
      action: 'billing.settings_updated',
      metadata: {
        changes: {
          walletAlertPercents: { from: '70, 90, 100', to: '40, 90' },
          marginWarningBps: { from: 0, to: 500 },
        },
      },
    });
    const refused = [
      { alerts: { walletUsedPercents: [] } },
      { alerts: { walletUsedPercents: [0] } },
      { alerts: { budgetUsedPercents: [101] } },
      { alerts: { budgetUsedPercents: [70.5] } },
      { alerts: { marginWarningBps: 10_000 } },
      { exchangeRate: { validHours: 0 } },
      { exchangeRate: { noticeHours: 24 } }, // not below the 24 hours of validity
      { exchangeRate: { validHours: 4 } }, // the notice is 4 hours
    ];
    for (const body of refused) expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
    expect((await saved({})).alerts).toEqual(dto.alerts);
    await saved({ alerts: { marginWarningBps: 0 } });
    await expect(
      h.prisma.$executeRaw`UPDATE billing_settings SET wallet_alert_percents = '{0}'`,
    ).rejects.toThrow(/billing_settings_alerts_check/);
    const member = session(id('ws'));
    expect((await call(h, member, 'PATCH', URL, { alerts: {} })).status).toBe(403);
  });
});

describe('exchange rate', () => {
  const rate = async () => (await saved({})).exchangeRate;
  async function alerts() {
    h.fakes.events.length = 0;
    await h.runJob(BILLING_JOBS.deliverAlerts);
    return h.fakes.events.filter((e) => e.type === 'billing.exchange_rate_expiring');
  }

  it('is announced before it expires and when it has, and a new rate ends that', async () => {
    await saved({ tomanPerUsd: '310000' });
    expect(await rate()).toEqual({
      setAt: NOW.toISOString(),
      validHours: 24,
      noticeHours: 4,
      expiresAt: at(24).toISOString(),
      expiresSoon: false,
      stale: false,
    });
    h.fakes.now = new Date(at(20).getTime() - 1);
    expect(await alerts()).toEqual([]);
    h.fakes.now = at(20);
    expect(await rate()).toMatchObject({ expiresSoon: true, stale: false });
    const expiresAt = at(24).toISOString();
    const type = 'billing.exchange_rate_expiring';
    const soon = { type, expiresAt, expired: false, occurredAt: at(20).toISOString() };
    expect(await alerts()).toEqual([soon]);
    h.fakes.now = at(23);
    expect(await alerts()).toEqual([soon]); // a repeat is recognisable
    h.fakes.now = at(24);
    expect(await rate()).toMatchObject({ expiresSoon: false, stale: true });
    expect(await alerts()).toEqual([{ type, expiresAt, expired: true, occurredAt: expiresAt }]);
    // It warns; it does not stop anyone from paying.
    await fund(h, ws, 300);
    await saved({ tomanPerUsd: '320000' });
    expect(await rate()).toMatchObject({ stale: false, setAt: at(24).toISOString() });
    expect(await alerts()).toEqual([]);
  });

  it('fires at another time when the validity or the notice changes', async () => {
    await saved({ tomanPerUsd: '311000' });
    h.fakes.now = at(10);
    expect(await alerts()).toEqual([]);
    await saved({ exchangeRate: { noticeHours: 14 } });
    expect(await alerts()).toMatchObject([{ expired: false }]);
    await saved({ exchangeRate: { validHours: 10, noticeHours: 1 } });
    expect(await alerts()).toMatchObject([{ expired: true, expiresAt: at(10).toISOString() }]);
    await saved({ exchangeRate: { validHours: 72 } });
    expect(await alerts()).toEqual([]);
  });

  it('is renewed by a confirmation, not by saving a form with the same rate', async () => {
    await saved({ tomanPerUsd: '312000' });
    h.fakes.now = at(30);
    expect((await saved({ tomanPerUsd: '312000', taxBps: 0 })).exchangeRate?.stale).toBe(true);
    const confirmed = await saved({ confirmExchangeRate: true });
    expect(confirmed.exchangeRate).toMatchObject({ stale: false, setAt: at(30).toISOString() });
    expect(h.fakes.audits.at(-1)).toMatchObject({
      metadata: {
        changes: { exchangeSetAt: { from: NOW.toISOString(), to: at(30).toISOString() } },
      },
    });
  });

  it('counts as stale when no operator ever set it', async () => {
    await h.prisma.billingSettings.update({
      where: { id: 'default' },
      data: { exchangeSetAt: null },
    });
    expect(await rate()).toMatchObject({ setAt: null, expiresAt: null, stale: true });
    expect(await alerts()).toMatchObject([{ expiresAt: null, expired: true }]);
  });
});
