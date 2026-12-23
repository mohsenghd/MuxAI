// @vitest-environment jsdom
// All API answers here are stubs; nothing in this file talks to the real API.
import { quotaWindowSchema, routingDistributionSchema, supplyAccountEconomicsSchema, type QuotaWindowDto, type SupplyAccountEconomicsDto } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import supply from '../messages/en/supply.json';
import analytics from '../messages/en/supply-analytics.json';
import { AccountFigures } from '../src/features/admin/supply-analytics/account-economics.tsx';
import { accountDrawerTabs } from '../src/features/admin/supply-analytics/account-drawer-tabs.ts';
import { perMillionTokens, shareBps } from '../src/features/admin/supply-analytics/figures.ts';
import { RoutingCharts, Distribution } from '../src/features/admin/supply-analytics/routing-charts.tsx';
import { QuotaTable } from '../src/features/admin/supply-analytics/quota-table.tsx';
import { intervalOf } from '../src/features/admin/supply-analytics/ranges.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const emptyList = async (_url: string) => new Response(JSON.stringify({ data: [], nextCursor: null }));

const view = (children: React.ReactNode, respond = emptyList) => {
  vi.stubGlobal('fetch', vi.fn(respond));
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={{ common, errors, supply, 'supply-analytics': analytics }} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
};

const window = (extra: Partial<QuotaWindowDto> = {}) =>
  quotaWindowSchema.parse({
    definitionId: 'q1',
    scope: 'ACCOUNT',
    scopeId: 'a1',
    unit: 'REQUESTS',
    windowKind: 'FIXED',
    modelIds: null,
    label: null,
    allowance: '900000000000000001',
    usableAllowance: '900000000000000001',
    consumed: '200',
    reserved: '50',
    available: '750',
    windowStart: '2026-12-23T00:00:00.000Z',
    windowEnd: '2026-12-23T05:00:00.000Z',
    nextResetAt: null,
    lastSyncAt: null,
    usageSource: 'SUPPLIER_REPORTED',
    confidence: 'CONFIRMED',
    stale: false,
    exhaustedUntil: null,
    ...extra,
  });

describe('figures', () => {
  it('divides money by tokens in integers, rounding half up, and has no figure without tokens', () => {
    expect(perMillionTokens('120.000000000', '3000000')).toBe('40.000000000');
    expect(perMillionTokens('0.000000001', '2000000')).toBe('0.000000001');
    expect(perMillionTokens('-1.000000000', '3000000')).toBe('-0.333333333');
    expect(perMillionTokens('5.000000000', '0')).toBeNull();
    expect(shareBps('5', 10n)).toBe(5000);
    expect(shareBps('0', 0n)).toBe(0);
  });

  it('builds the ranges and refuses an unusable custom one', () => {
    const now = new Date('2026-12-23T10:00:00.000Z');
    expect(intervalOf('5m', now)).toEqual({ from: '2026-12-23T09:55:00.000Z' });
    expect(intervalOf('7d', now)).toEqual({ from: '2026-12-16T10:00:00.000Z' });
    expect(intervalOf('month', now)).toEqual({ from: '2026-12-01T00:00:00.000Z' });
    expect(intervalOf('custom', now)).toBeNull();
    expect(intervalOf('custom', now, { from: '2026-12-22T00:00Z', to: '2026-12-21T00:00Z' })).toBeNull();
    expect(intervalOf('custom', now, { from: '2026-12-22T00:00Z', to: '2026-12-25T00:00Z' })).toBeNull();
    expect(intervalOf('custom', now, { from: '2026-12-21T00:00Z', to: '2026-12-22T00:00Z' })).toEqual({
      from: '2026-12-21T00:00:00.000Z',
      to: '2026-12-22T00:00:00.000Z',
    });
  });
});

describe('quota table', () => {
  it('marks estimates differently from reported figures, in words and shape, and shows unknown as unknown', () => {
    view(
      <QuotaTable
        windows={[window(), window({ definitionId: 'q2', usageSource: 'ESTIMATED', confidence: 'LOW' })]}
        owner={() => 'Account one'}
      />,
    );
    // The component renders a table and a card list; take the table.
    const table = within(screen.getByRole('table'));
    const [reported, estimated] = table.getAllByTestId('source-mark');
    expect(reported!.getAttribute('data-estimate')).toBe('false');
    expect(reported!.textContent).toContain(supply.values.SUPPLIER_REPORTED);
    expect(reported!.textContent).toContain('◆');
    expect(estimated!.getAttribute('data-estimate')).toBe('true');
    expect(estimated!.textContent).toContain('≈');
    expect(estimated!.textContent).toContain(supply.values.ESTIMATED);
    expect(estimated!.className).toContain('border-dashed');
    expect(table.getByText('≈ 200')).toBeTruthy();
    // A large allowance stays exact, and an unknown reset is not a date or a zero.
    expect(table.getAllByText('900,000,000,000,000,001')).toHaveLength(2);
    expect(table.getAllByTestId('unknown')[0]!.textContent).toBe(analytics.common.unknown);
    expect(table.getAllByText(analytics.quota.neverSynced)).toHaveLength(2);
  });
});

const economics = (actual: Partial<SupplyAccountEconomicsDto['actual']> = {}) =>
  supplyAccountEconomicsSchema.parse({
    accountId: 'a1',
    accountName: 'Account one',
    termId: null,
    asOf: '2026-12-23T10:00:00.000Z',
    actual: {
      purchaseCost: '100.000000000',
      landedCost: '120.000000000',
      recognizedExpense: '120.000000000',
      incrementalExpense: '0.000000000',
      attributedNetRevenue: '230.000000000',
      promoUsage: '0.000000000',
      subscriptionUsageValue: '0.000000000',
      grossProfit: '110.000000000',
      grossMarginBps: null,
      returnOnCostBps: null,
      pendingCostRecords: 2,
      consumedTokens: '0',
      unknownUsageAttempts: 0,
      costPerMillionTokens: null,
      revenuePerMillionTokens: null,
      ...actual,
    },
    targets: { breakEvenRevenue: '120.000000000', targetMarginBps: 4000, targetRevenue: '200.000000000' },
    utilization: null,
    capacity: null,
    forecast: null,
    forecastUnavailable: 'NOT_ENOUGH_DATA',
    planning: { allocatedCost: '7.000000000', unallocatedAttempts: 0 },
  });

describe('account economics', () => {
  it('states the profit basis, flags an upper bound and never turns an unknown into zero', () => {
    view(<AccountFigures data={economics()} />);
    expect(screen.getByTestId('profit-basis').textContent).toContain(analytics.common.basisFull);
    expect(screen.getByTestId('profit-basis').textContent).toContain(analytics.common.upperBound);
    expect(screen.getByText('$110.00')).toBeTruthy();
    const unknown = screen.getAllByTestId('unknown').map((n) => n.textContent);
    // Margin, return, cost and revenue per million and the utilisation.
    expect(unknown).toHaveLength(5);
    expect(unknown.every((text) => text!.startsWith(analytics.common.unknown))).toBe(true);
    expect(screen.getByText(analytics.economics.noForecast.NOT_ENOUGH_DATA, { exact: false })).toBeTruthy();
    expect(screen.queryByText(analytics.economics.forecastBasis, { exact: false })).toBeNull();
  });

  it('shows a known margin and drops the upper-bound note once nothing is pending', () => {
    view(<AccountFigures data={economics({ pendingCostRecords: 0, grossMarginBps: 4783 })} />);
    expect(screen.getByText('47.83%')).toBeTruthy();
    expect(screen.getByTestId('profit-basis').textContent).not.toContain(analytics.common.upperBound);
  });
});

describe('account drawer tabs', () => {
  it('exports usage, economics and history tabs that do not clash with the inventory tabs', () => {
    expect(accountDrawerTabs.map((tab) => tab.id)).toEqual(['usage', 'economics', 'history']);
    for (const id of ['overview', 'connection', 'renewals', 'workspaces', 'events']) {
      expect(accountDrawerTabs.map((tab) => tab.id)).not.toContain(id);
    }
    view(
      <>
        {accountDrawerTabs.map(({ id, Label }) => (
          <Label key={id} />
        ))}
      </>,
    );
    expect(document.body.textContent).toContain(analytics.tabs.economics);
  });
});

describe('routing charts', () => {
  it('shows the reported distribution and refusals, with unknown latency and no invented share', () => {
    view(
      <Distribution
        data={routingDistributionSchema.parse({
          from: '2026-12-22T10:00:00.000Z',
          to: '2026-12-23T10:00:00.000Z',
          requests: { served: 3, failed: 0, noRoute: 1, withFailover: 0 },
          rows: [{ routeId: 'r1', providerId: 'p1', accountId: 'a1', poolId: null, attempts: 3, successes: 0, failures: 0, shareBps: null, averageLatencyMs: null, averageFirstContentMs: null }],
          refusals: [{ reason: 'capacity', count: 1 }],
        })}
      />,
    );
    expect(screen.getByText(analytics.routing.noShare)).toBeTruthy();
    expect(screen.getByTestId('unknown')).toBeTruthy();
    expect(screen.getByText(analytics.routing.reasons.capacity)).toBeTruthy();
  });

  it('says "not available yet" when the distribution route does not exist', async () => {
    const me = { user: { id: 'u', email: 'o@mock.test', name: 'Op', locale: 'en', isPlatformOperator: true }, memberships: [], activeWorkspaceId: null, csrfToken: 'x', mode: 'demo' };
    view(<RoutingCharts />, async (url) => {
      if (url.endsWith('/api/me')) return new Response(JSON.stringify({ data: me }));
      if (url.includes('routing/distribution')) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 });
      return emptyList(url);
    });
    expect(await screen.findByText(analytics.routing.requestsBody)).toBeTruthy();
    expect(screen.getByText(analytics.routing.refusalsBody)).toBeTruthy();
    expect(screen.queryAllByTestId('bar-list')).toHaveLength(0);
  });
});
