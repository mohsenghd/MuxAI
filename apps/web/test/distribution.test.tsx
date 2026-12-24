// @vitest-environment jsdom
import { distributionPreviewSchema, poolSharesSchema, previewDistributionSchema, supplierBalanceReadDtoSchema, type AccountDrainDto } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import admin from '../messages/en/admin.json';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import notifications from '../messages/en/notifications.json';
import supply from '../messages/en/supply.json';
import analytics from '../messages/en/supply-analytics.json';
import cx from '../messages/en/supply-connections.json';
import adminFa from '../messages/fa/admin.json';
import errorsFa from '../messages/fa/errors.json';
import notificationsFa from '../messages/fa/notifications.json';
import supplyFa from '../messages/fa/supply.json';
import cxFa from '../messages/fa/supply-connections.json';
import { isBundle } from '../src/features/admin/supply/account-forms.tsx';
import { aboveBound } from '../src/features/admin/cost-bound.tsx';
import { BalanceReading } from '../src/features/admin/supplier-balance.tsx';
import { DrainText, PreviewResult, SharesTable, WeightText } from '../src/features/admin/supply/distribution.tsx';
import { policyConfig } from '../src/features/admin/supply/routing-screen.tsx';
import { ApiError } from '../src/lib/api/client.ts';

vi.mock('next/navigation', async (original) => ({ ...(await original<object>()), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/en', useSearchParams: () => new URLSearchParams() }));

const messages = { admin, common, errors, supply, 'supply-analytics': analytics, 'supply-connections': cx };
const view = (node: React.ReactNode) =>
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
    </NextIntlClientProvider>,
  );
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = (over: object) => ({
  routeId: 'r', providerId: 'p', providerName: 'Seller', accountId: 'a', accountName: 'Plan A', poolId: 'pool', supplyType: 'SUBSCRIPTION_CAPACITY', synthetic: false,
  weight: 1, standby: false, requests: 100, beyondBundle: 7, shareBps: 10000, excluded: null, ranOut: null, ...over,
});

describe('distribution preview', () => {
  it('shows standby, the reason with its remedy and the margin of an excluded account', () => {
    const preview = distributionPreviewSchema.parse({
      modelId: 'm', requests: 100, unplaced: 0, modelPolicy: { policyId: null, version: null, strategy: 'SUBSCRIPTION_PREFERRED' }, poolPolicies: [], marginGuard: 'applied',
      basis: 'SEQUENTIAL_FROM_CURRENT_STATE', measuredAt: '2026-12-24T00:00:00.000Z',
      rows: [
        row({}),
        row({ accountId: 'b', accountName: 'Plan B', weight: 0, standby: true, requests: 0, shareBps: 0 }),
        row({ accountId: 'c', accountName: 'Plan C', requests: 0, shareBps: 0, excluded: { reason: 'account_reserve', clause: null, margin: null } }),
        row({ accountId: 'd', accountName: 'Plan D', requests: 0, shareBps: 0, excluded: { reason: 'margin', clause: null, margin: { basis: 'METERED_OVERFLOW', unit: 'output', planningRate: '1.000000000', meteredRate: '9.000000000', limit: '3.000000000' } } }),
      ],
    });
    view(<PreviewResult preview={preview} poolId="pool" />);
    expect(screen.getAllByText(cx.distribution.standby).length).toBeGreaterThan(0);
    expect(screen.getAllByText(cx.remedy.account_reserve).length).toBeGreaterThan(0);
    expect(screen.getAllByTestId('margin-refusal')[0]!.textContent).toContain(cx.distribution.basis.METERED_OVERFLOW);
  });

  it('asks for 100 requests in a body the contract accepts, and says nothing is counted in both languages', () => {
    expect(previewDistributionSchema.safeParse({ modelId: 'm', workspaceId: 'w', surface: 'api', inputTokens: 1, maxOutputTokens: 1, requests: 100 }).success).toBe(true);
    expect(cx.distribution.nothingSent).toContain('nothing is dispatched, charged, consumed or counted');
    expect(cxFa.distribution.nothingSent).toBeTruthy();
    expect(supplyFa.refusals.account_reserve).toBeTruthy();
  });

  it('shows an empty state, not figures, for a period without traffic', () => {
    view(<SharesTable shares={poolSharesSchema.parse({ poolId: 'pool', from: '2026-12-23T00:00:00.000Z', to: '2026-12-24T00:00:00.000Z', policy: { policyId: null, version: null, strategy: 'WEIGHTED' }, changedAt: null, observedRequests: 0, rows: [] })} />);
    expect(screen.getByText(cx.distribution.noTraffic)).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});

describe('weight and draining', () => {
  const drain = (over: Partial<AccountDrainDto>): AccountDrainDto => ({ accountId: 'a', accountName: 'A', selectable: false, stoppedBy: ['ROUTING_DISABLED'], inFlight: 2, drained: false, measuredAt: '2026-12-24T00:00:00.000Z', ...over });

  it('calls weight 0 standby and counts what still runs on a paused account', () => {
    view(
      <>
        <WeightText weight={0} />
        <DrainText drain={drain({})} />
      </>,
    );
    expect(screen.getByText(cx.distribution.standby)).toBeTruthy();
    expect(screen.getByTestId('drain').textContent).toContain('No new requests; 2 in flight');
    cleanup();
    view(<DrainText drain={drain({ inFlight: null })} />);
    expect(screen.getByTestId('drain').textContent).toContain(cx.distribution.stoppingUnknown);
  });

  it('writes each reserve of the pool policy as one of its two forms', () => {
    const config = policyConfig({ strategy: 'ROUND_ROBIN', 'reservePct:a': '1000', 'reserveAmount:a': '', 'reserveUnit:a': 'REQUESTS', 'reservePct:b': '', 'reserveAmount:b': '50', 'reserveUnit:b': 'REQUESTS', 'reservePct:c': '', 'reserveAmount:c': '' });
    expect(config.constraints?.accountReserves).toEqual([
      { accountId: 'a', reserveBps: 1000 },
      { accountId: 'b', reserveUnits: { unit: 'REQUESTS', amount: '50' } },
    ]);
  });
});

describe('seller balance read', () => {
  it('shows the sellers strings and says it is not a quota, or why it was not read', () => {
    view(<BalanceReading read={supplierBalanceReadDtoSchema.parse({ reason: null, report: { source: 'supplier', reportedAt: '2026-12-24T00:00:00.000Z', available: true, balances: [{ currency: 'CNY', total: '110.00', granted: null, toppedUp: null }] } })} />);
    expect(screen.getByTestId('supplier-balance').textContent).toBe('110.00 CNY');
    expect(screen.getByText(/not a quota/)).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    cleanup();
    view(<BalanceReading read={{ report: null, reason: 'NOT_CALLED_IN_DEMO_MODE' }} />);
    expect(screen.getByTestId('balance-reason').textContent).toContain(admin.supplierBalance.reason.NOT_CALLED_IN_DEMO_MODE);
    expect(Object.keys(adminFa.supplierBalance.reason)).toEqual(Object.keys(admin.supplierBalance.reason));
  });
});

describe('stating a cost above the bound', () => {
  it('sends the confirming flag only after the operator confirms', async () => {
    const send = vi.fn(async () => ({}));
    const close = vi.fn();
    const recover = aboveBound(send);
    expect(recover(new ApiError(409, 'ALREADY_RESOLVED', 'x'), {}, close)).toBeNull();
    view(recover(new ApiError(409, 'SUPPLIER_COST_ABOVE_BOUND', 'x', { supplierCostBound: '2.000000000' }), { supplierCost: '3.000000000' }, close));
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-above-bound'));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(send).toHaveBeenCalledWith({ supplierCost: '3.000000000', confirmAboveBound: true });
    expect(errorsFa.SUPPLIER_COST_ABOVE_BOUND && errors.SUPPLIER_COST_ABOVE_BOUND).toBeTruthy();
  });
});

describe('a stated cost the engine will not take', () => {
  const refusal = (details: Record<string, unknown>) => new ApiError(409, 'OVERFLOW_NOT_OPEN', 'x', details);

  it('offers the only figure the engine holds, and sends it only on the click', async () => {
    const send = vi.fn(async () => ({}));
    const close = vi.fn();
    view(aboveBound(send)(refusal({ supplierCost: '1.250000000' }), { supplierCost: '3.000000000', reason: 'invoice' }, close));
    expect(screen.getByTestId('overflow-not-open').textContent).toContain('the only figure that can be stated is');
    expect(screen.getByTestId('overflow-not-open').textContent).toContain('1.25');
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('state-engine-figure'));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(send).toHaveBeenCalledWith({ supplierCost: '1.250000000', reason: 'invoice' });
  });

  it('says to try again later while the settlement has not arrived, and offers nothing', () => {
    view(aboveBound(vi.fn(async () => ({})))(refusal({ supplierCost: null, split: 'HELD' }), {}, vi.fn()));
    expect(screen.getByText(admin.costBound.notArrived)).toBeTruthy();
    expect(screen.queryByTestId('state-engine-figure')).toBeNull();
    expect(adminFa.costBound.notArrived && adminFa.costBound.heldElsewhere && errorsFa.OVERFLOW_NOT_OPEN).toBeTruthy();
  });
});

describe('reworded new-term notices and margin label', () => {
  it('no longer say that a renewal changed the price', () => {
    for (const name of ['rates_republished', 'stated_rate_kept'] as const) {
      expect(notifications.kinds.supply[name]).toContain('A new term or bundle was recorded for {accountName}');
      expect(notifications.kinds.supply[name]).not.toContain('changed the price');
      expect(notificationsFa.kinds.supply[name]).not.toContain('قیمت را تغییر داد');
    }
    expect(supply.margin.overflowRate).toBeTruthy();
    expect(supplyFa.margin.overflowRate).toBeTruthy();
  });
});

describe('bundle accounts and the undetermined overage gate', () => {
  it('knows a bundle from the renewal action the server refuses', () => {
    const renew = (allowed: boolean) => ({ allowedActions: [{ action: 'renew', allowed, ...(allowed ? {} : { disabledReason: { code: 'BUNDLE_DOES_NOT_RENEW' } }) }] });
    expect(isBundle(renew(false))).toBe(true);
    expect(isBundle(renew(true))).toBe(false);
  });

  it('words an unanswered gate as not safe, and every new refusal in both languages', () => {
    expect(cx.gap.UNKNOWN).toContain('not safe');
    expect(cxFa.gap.UNKNOWN).toBeTruthy();
    for (const code of ['ATTESTATION_REQUIRED', 'ATTESTATION_NOT_NEEDED', 'CONNECTION_NOT_VERIFIED', 'BUNDLE_DOES_NOT_RENEW'] as const) {
      for (const messages of [supply.reasons, supplyFa.reasons, errors, errorsFa]) expect(messages[code]).toBeTruthy();
    }
  });
});
