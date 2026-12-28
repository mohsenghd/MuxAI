// @vitest-environment jsdom
// All API answers here are stubs; nothing in this file talks to the real API.
import { quotaWindowSchema, routingDistributionSchema, supplyAccountEconomicsSchema, supplyUsageSchema, type QuotaWindowDto, type SupplyAccountDto, type SupplyAccountEconomicsDto, SUPPLY_NOT_IN_SERVICE_REASONS, SUPPLY_NO_RATE_MODEL_ID, ROUTE_REFUSAL_REASONS } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatCalendarDate, formatDateTime } from '@muxai/ui';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import supply from '../messages/en/supply.json';
import analytics from '../messages/en/supply-analytics.json';
import analyticsFa from '../messages/fa/supply-analytics.json';
import commonFa from '../messages/fa/common.json';
import errorsFa from '../messages/fa/errors.json';
import supplyFa from '../messages/fa/supply.json';
import { AccountFigures } from '../src/features/admin/supply-analytics/account-economics.tsx';
import { accountDrawerTabs } from '../src/features/admin/supply-analytics/account-drawer-tabs.ts';
import { shareBps } from '../src/features/admin/supply-analytics/figures.ts';
import { RoutingCharts, Distribution } from '../src/features/admin/supply-analytics/routing-charts.tsx';
import { HistoryTab } from '../src/features/admin/supply-analytics/account-tabs.tsx';
import { ProfitBasis } from '../src/features/admin/supply-analytics/marks.tsx';
import { UsageFigures } from '../src/features/admin/supply-analytics/usage-report.tsx';
import { QuotaTable } from '../src/features/admin/supply-analytics/quota-table.tsx';
import { Capacity, MarginFindings, PerAccount, Totals } from '../src/features/admin/supply-analytics/economics-screen.tsx';
import { StepUpDialog } from '../src/components/step-up-dialog.tsx';
import { MissingRate, PlanningRates } from '../src/features/admin/supply-analytics/planning-rate.tsx';
import { intervalOf } from '../src/features/admin/supply-analytics/ranges.ts';
import { KEY } from '../src/features/admin/supply-analytics/data.ts';

// The address bar as the economics page sees it; a test changes it the way a link on the page does.
const address = vi.hoisted(() => ({ query: '' }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useSearchParams: () => new URLSearchParams(address.query),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const emptyList = async (_url: string) => new Response(JSON.stringify({ data: [], nextCursor: null }));

const view = (children: React.ReactNode, respond = emptyList, locale: 'en' | 'fa' = 'en') => {
  vi.stubGlobal('fetch', vi.fn(respond));
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === 'en' ? { common, errors, supply, 'supply-analytics': analytics } : { common: commonFa, errors: errorsFa, supply: supplyFa, 'supply-analytics': analyticsFa }}
        timeZone="UTC"
      >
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
    windowSeconds: 18000,
    renews: true,
    overflowMetered: false,
    lastSyncSource: null,
    calendarUnit: null,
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
  it('scales bar lengths in integers', () => {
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
      grossProfitBasis: 'FULL',
      usageSource: 'MEASURED',
      confidence: 'HIGH',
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
    expect(screen.getByTestId('profit-basis').textContent).toContain(analytics.common.basis.FULL);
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

  it('names the model of every row, so two routes of one account do not read as duplicates', async () => {
    const capabilities = { streaming: true, tools: false, structuredOutput: false, vision: false, embeddings: false, image: false, audio: false, video: false };
    const route = (id: string, modelId: string) => ({ id, modelId, providerId: 'p1', providerName: 'P', upstreamModel: modelId, enabled: true, priority: 1, disabledCapabilities: [], contextWindow: null, maxConcurrency: null, firstContentTimeoutMs: 1, idleTimeoutMs: 1, totalTimeoutMs: 1, options: {}, currentCost: null });
    const models = ['one', 'two'].map((n, i) => ({ id: `m${i}`, displayName: `Model ${n}`, kind: 'CHAT', capabilities, contextWindow: null, maxOutputTokens: null, media: null, enabled: true, demo: true, routes: [route(`r${i}`, `m${i}`)], updatedAt: '2026-12-23T00:00:00.000Z' }));
    const row = (routeId: string) => ({ routeId, providerId: 'p1', accountId: 'a1', poolId: null, attempts: 1, successes: 1, failures: 0, shareBps: 5000, averageLatencyMs: 3, averageFirstContentMs: null });
    view(
      <Distribution
        data={routingDistributionSchema.parse({
          from: '2026-12-22T10:00:00.000Z',
          to: '2026-12-23T10:00:00.000Z',
          requests: { served: 2, failed: 0, noRoute: 0, withFailover: 0 },
          rows: [row('r0'), row('r1')],
          refusals: [],
        })}
      />,
      async (url) => (url.includes('/api/admin/models') ? new Response(JSON.stringify({ data: models })) : emptyList(url)),
    );
    expect(await screen.findByText('Model one')).toBeTruthy();
    expect(screen.getByText('Model two')).toBeTruthy();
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

describe('server figures', () => {
  it("shows the server's cost per million tokens and its usage certainty, deriving nothing", () => {
    // Deliberately not 120 / 3,000,000 tokens: whatever the server says is what is shown.
    view(<AccountFigures data={economics({ consumedTokens: '3000000', costPerMillionTokens: '41.500000000', usageSource: 'ESTIMATED', confidence: 'LOW' })} />);
    expect(screen.getByText('$41.50')).toBeTruthy();
    expect(screen.getAllByTestId('source-mark')[0]!.getAttribute('data-estimate')).toBe('true');
  });

  it('labels every profit basis', () => {
    const values = ['FULL', 'BEFORE_UNUSED_CAPACITY_COST', 'BEFORE_FIXED_CAPACITY_COST', 'CONTRIBUTION_BEFORE_FIXED_CAPACITY_COST'] as const;
    view(
      <>
        {values.map((basis) => (
          <ProfitBasis key={basis} basis={basis} />
        ))}
      </>,
    );
    expect(screen.getAllByTestId('profit-basis').map((n) => n.textContent)).toEqual(values.map((v) => analytics.common.basis[v]));
  });

  it('shows usage totals, rows outside every pool and the time series as reported', () => {
    const figures = { requests: '2', inputTokens: '10', outputTokens: '5', unknownUsageAttempts: '1', usageSource: 'ESTIMATED', confidence: 'LOW' };
    view(
      <UsageFigures
        groupBy="pool"
        data={supplyUsageSchema.parse({
          from: '2026-12-23T09:00:00.000Z',
          to: '2026-12-23T10:00:00.000Z',
          stepSeconds: 60,
          totals: figures,
          rows: [{ key: null, label: null, ...figures }],
          series: [{ at: '2026-12-23T09:00:00.000Z', requests: '2', tokens: '15' }],
        })}
      />,
    );
    expect(screen.getByText(analytics.usage.outsidePools)).toBeTruthy();
    expect(screen.getAllByTestId('series')).toHaveLength(2);
    expect(screen.getAllByTestId('source-mark').every((n) => n.getAttribute('data-estimate') === 'true')).toBe(true);
    expect(screen.getAllByText('Attempts with unknown usage: 1')).toHaveLength(2);
  });
});

describe('request history', () => {
  const account = { id: 'a1' } as SupplyAccountDto;
  const decision = {
    id: 'd1',
    requestId: 'req_history_1',
    workspaceId: 'w1',
    modelId: 'synthetic-chat',
    surface: 'api',
    outcome: 'FAILED',
    modelPolicy: { policyId: null, version: null, strategy: 'SUBSCRIPTION_PREFERRED' },
    poolPolicies: [],
    candidates: [],
    omitted: 0,
    chosen: { routeId: 'r1', accountId: 'a1', poolId: null },
    attempts: 2,
    failovers: 1,
    createdAt: '2026-12-23T09:00:00.000Z',
  };
  const notFound = () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 });

  it('lists the routing decisions of this account only', async () => {
    const asked: string[] = [];
    view(<HistoryTab account={account} />, async (url) => {
      if (!url.includes('routing/decisions')) return emptyList(url);
      asked.push(url);
      return new Response(JSON.stringify({ data: [decision], nextCursor: null }));
    });
    expect((await screen.findAllByText('req_history_1')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(analytics.history.routingOutcomes.FAILED).length).toBeGreaterThan(0);
    expect(asked.every((url) => url.includes('accountId=a1'))).toBe(true);
  });

  it('says it is not available when the route does not exist', async () => {
    view(<HistoryTab account={account} />, async (url) => (url.includes('routing/decisions') ? notFound() : emptyList(url)));
    expect(await screen.findByText(analytics.history.requestsBody)).toBeTruthy();
    expect(screen.queryByText('req_history_1')).toBeNull();
  });
});

describe('found in the browser pass', () => {
  it('shows fractions of a cent to six places and keeps the exact amount', () => {
    view(<AccountFigures data={economics({ grossProfit: '0.012913999' })} />);
    expect(screen.getByText('$0.012914').getAttribute('title')).toBe('0.012913999 USD');
  });

  it('shows unknown, never zero, for an account without a recorded term (null costs)', () => {
    const data = economics({ purchaseCost: null, landedCost: null, recognizedExpense: '0.000000000', pendingCostRecords: 0 });
    view(<AccountFigures data={{ ...data, targets: { breakEvenRevenue: null, targetMarginBps: 4000, targetRevenue: null } }} />);
    expect(screen.getByText(analytics.economics.nothingRecorded)).toBeTruthy();
    // Purchase, landed, return on cost, cost per million, break-even and target revenue.
    expect(screen.getAllByText(analytics.economics.whyNoCost)).toHaveLength(6);
    for (const label of ['purchaseCost', 'landedCost', 'breakEven', 'targetRevenue'] as const) {
      const value = screen.getByText(analytics.economics[label]).parentElement!.querySelector('dd')!;
      expect(value.textContent).toContain(analytics.economics.whyNoCost);
      expect(value.textContent).not.toContain('$');
    }
  });

  it('keeps a recorded cost when termId is null, and says why a target is missing', () => {
    const data = economics({ pendingCostRecords: 0 });
    view(<AccountFigures data={{ ...data, targets: { ...data.targets, targetRevenue: null } }} />);
    expect(data.termId).toBeNull();
    expect(screen.getByText('$100.00')).toBeTruthy();
    expect(screen.queryByText(analytics.economics.nothingRecorded)).toBeNull();
    expect(screen.getByText(analytics.economics.whyRefundsExceed)).toBeTruthy();
  });

  it('draws quota windows as cards in a narrow container', () => {
    view(<QuotaTable cards windows={[window()]} owner={() => 'Account one'} />);
    expect(screen.getByTestId('quota-cards')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});

describe('the last synchronization of a window', () => {
  it('says whether the supplier reported it or an operator confirmed it', () => {
    const at = '2026-12-23T01:00:00.000Z';
    view(
      <QuotaTable
        cards
        windows={[
          window({ lastSyncAt: at, lastSyncSource: 'SUPPLIER_REPORTED' }),
          window({ definitionId: 'q2', lastSyncAt: at, lastSyncSource: 'MANUALLY_CONFIRMED' }),
        ]}
        owner={(w) => w.definitionId}
      />,
    );
    const [reported, confirmed] = within(screen.getByTestId('quota-cards')).getAllByRole('listitem');
    const lead = (text: string) => new RegExp(text.replace('{time}', ''));
    expect(within(reported!).getByText(lead(analytics.quota.syncedSupplier))).toBeTruthy();
    expect(within(confirmed!).getByText(lead(analytics.quota.syncedManual))).toBeTruthy();
    expect(within(confirmed!).queryByText(lead(analytics.quota.syncedSupplier))).toBeNull();
  });
});

describe('refusal reasons of the routing chart', () => {
  it('have a text in both languages for every reason of the contract', () => {
    for (const messages of [analytics, analyticsFa]) {
      const reasons: Record<string, string> = messages.routing.reasons;
      expect(ROUTE_REFUSAL_REASONS.filter((reason) => !reasons[reason]?.trim())).toEqual([]);
    }
  });
});

describe('a usage bundle', () => {
  it('says that it does not renew instead of naming a next reset', () => {
    view(<QuotaTable cards windows={[window({ renews: false })]} owner={() => 'Bundle account'} />);
    expect(screen.getByText(supply.quota.bundle)).toBeTruthy();
    expect(screen.queryByText(new RegExp(`^${analytics.quota.reset}:`))).toBeNull();
  });
});

describe('margin breaches and warnings', () => {
  const finding = (accountName: string) => ({
    accountId: accountName,
    accountName,
    modelId: 'm1',
    agreementId: 'g1',
    supplierId: 's1',
    costRateId: 'c1',
    routeIds: null,
    prices: [{ scope: 'PUBLIC', workspaceId: null, targetMarginBps: 4000, discountBps: 0, dimensions: [{ dimension: 'input', unitCost: '2.000000000', maximumUnitCost: '1.000000000' }] }],
  });
  const answer = (body: object) => async (url: string) =>
    url.includes('margin/breaches') ? new Response(JSON.stringify({ data: { checkedAt: '2026-12-23T10:00:00.000Z', ...body } })) : emptyList(url);
  const text = analytics.breaches;

  it('shows a breach and a warning apart, each worded on its row', async () => {
    view(<MarginFindings />, answer({ breaches: [finding('Over account')], warnings: [finding('Close account')] }));
    const breaches = within((await screen.findByRole('heading', { name: text.breach.title })).parentElement!);
    const warnings = within(screen.getByRole('heading', { name: text.warning.title }).parentElement!);
    expect(breaches.getAllByText(text.breach.badge).length).toBeGreaterThan(0);
    expect(breaches.queryByText('Close account')).toBeNull();
    expect(warnings.getAllByText(text.warning.badge).length).toBeGreaterThan(0);
    expect(warnings.queryByText('Over account')).toBeNull();
    expect(warnings.getAllByText('Close account').length).toBeGreaterThan(0);
  });

  it('says on the row when a finding was judged at the metered overflow rate', async () => {
    view(<MarginFindings />, answer({ breaches: [{ ...finding('Overflow account'), overflowRate: true }], warnings: [finding('Plain account')] }));
    const breaches = within((await screen.findByRole('heading', { name: text.breach.title })).parentElement!);
    const warnings = within(screen.getByRole('heading', { name: text.warning.title }).parentElement!);
    expect(breaches.getAllByText(supply.margin.overflowRate).length).toBeGreaterThan(0);
    expect(warnings.queryByText(supply.margin.overflowRate)).toBeNull();
  });

  it('says there is none of either when both lists are empty', async () => {
    view(<MarginFindings />, answer({ breaches: [], warnings: [] }));
    expect(await screen.findByText(text.breach.empty)).toBeTruthy();
    expect(screen.getByText(text.warning.empty)).toBeTruthy();
  });

  it('does not claim there are no warnings when the answer carries none at all', async () => {
    view(<MarginFindings />, answer({ breaches: [] }));
    expect(await screen.findByText(text.warning.notReported)).toBeTruthy();
    expect(screen.queryByText(text.warning.empty)).toBeNull();
  });
});

describe('differences from the capacity record', () => {
  const none = { unrecordedAttempts: 0, unrecordedTokens: '0', upperBoundAttempts: 0, parkedHolds: 0, operatorCorrections: 0, acrossRangeEdge: 0 };
  const some = { ...none, unrecordedAttempts: 2, unrecordedTokens: '9007199254740993', parkedHolds: 1 };
  const text = analytics.differences;
  const sentence = (template: string, count: string) => template.replace('{count}', count);
  const totals = {
    procurementPaid: '0.000000000',
    purchaseCost: '0.000000000',
    landedCost: '0.000000000',
    recognizedExpense: '0.000000000',
    incrementalExpense: '0.000000000',
    attributedNetRevenue: '0.000000000',
    promoUsage: '0.000000000',
    subscriptionUsageValue: '0.000000000',
    grossProfit: '0.000000000',
    grossProfitBasis: 'FULL',
    grossMarginBps: null,
    pendingCostRecords: 0,
    consumedTokens: '100',
    usageSource: 'ESTIMATED',
    confidence: 'LOW',
    unknownUsageAttempts: 2,
    costPerMillionTokens: null,
    revenuePerMillionTokens: null,
  };
  const summary = (extra: object) => async (url: string) =>
    url.includes('economics/summary')
      ? new Response(JSON.stringify({ data: { groupBy: 'supplier', from: '2026-12-01T00:00:00.000Z', to: '2026-12-23T00:00:00.000Z', totals, rows: [], ...extra } }))
      : emptyList(url);
  const account = (capacityComparison?: typeof none) => ({ ...economics({ unknownUsageAttempts: 2, confidence: 'LOW' }), capacityComparison });

  it('lists one sentence per non-zero figure on the account view, keeping large token counts exact', () => {
    view(<AccountFigures data={account(some)} />);
    const block = within(screen.getByTestId('capacity-differences'));
    expect(block.getAllByRole('listitem')).toHaveLength(3);
    expect(block.getByText(sentence(text.unrecordedAttempts, '2'))).toBeTruthy();
    expect(block.getByText(sentence(text.unrecordedTokens, '9,007,199,254,740,993'))).toBeTruthy();
    expect(block.getByText(sentence(text.parkedHolds, '1'))).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(analytics.economics.unknownUsage)).toBeTruthy();
  });

  it('draws nothing on the account view when all figures are zero or the field is absent', () => {
    view(<AccountFigures data={account(none)} />);
    expect(screen.queryByTestId('capacity-differences')).toBeNull();
    cleanup();
    view(<AccountFigures data={account(undefined)} />);
    expect(screen.queryByTestId('capacity-differences')).toBeNull();
  });

  it('shows the block and the wider unknown-usage label on the period summary', async () => {
    view(<Totals />, summary({ capacityComparison: { ...none, acrossRangeEdge: 3 } }));
    expect(await screen.findByText(sentence(text.acrossRangeEdge, '3'))).toBeTruthy();
    expect(screen.getByText(sentence(analytics.common.unknownAttempts, '2'))).toBeTruthy();
    expect(screen.getByTestId('source-mark').getAttribute('data-estimate')).toBe('true');
  });

  it('draws nothing on the period summary when all figures are zero or the field is absent', async () => {
    for (const extra of [{ capacityComparison: none }, {}]) {
      view(<Totals />, summary(extra));
      expect(await screen.findByText(analytics.economics.costScope)).toBeTruthy();
      expect(screen.queryByTestId('capacity-differences')).toBeNull();
      cleanup();
    }
  });
});

describe('integration pass: capacity that cannot serve, and cost not recognised yet', () => {
  const overview = {
    asOf: '2026-12-23T10:00:00.000Z',
    accounts: { active: 0, expiring: 0, degraded: 0, degradedAccountIds: [], notInService: [] },
    capacity: { byUnit: [], accountsWithoutQuota: 0 },
    month: {
      from: '2026-12-01T00:00:00.000Z', procurementPaid: '0.000000000', recognizedExpense: '0.000000000', incrementalExpense: '0.000000000',
      attributedNetRevenue: '0.000000000', promoUsage: '0.000000000', subscriptionUsageValue: '0.000000000', grossProfit: '0.000000000',
      grossProfitBasis: 'FULL', grossMarginBps: null, pendingCostRecords: 0, consumedTokens: '0', usageSource: 'MEASURED',
      confidence: 'HIGH', unknownUsageAttempts: 0, costPerMillionTokens: null, revenuePerMillionTokens: null,
    },
    forecast: { basis: 'TRAILING_DAILY_AVERAGE', capacityReserve: [] },
  };

  it('lists what the server says is not in service, with a label for every reason', async () => {
    const notInService = [
      { accountId: 'a1', accountName: 'Account one', reasons: [...SUPPLY_NOT_IN_SERVICE_REASONS] },
      { accountId: 'a2', accountName: 'Account two', reasons: ['ENFORCEMENT_HOLD'] },
    ];
    view(<Capacity />, async (url) =>
      url.includes('supply/overview')
        ? new Response(JSON.stringify({ data: { ...overview, accounts: { ...overview.accounts, notInService } } }))
        : emptyList(url),
    );
    const block = within(await screen.findByTestId('not-in-service'));
    const [first, second] = block.getAllByRole('listitem');
    for (const reason of SUPPLY_NOT_IN_SERVICE_REASONS) expect(first!.textContent).toContain(supply.overview.notInServiceReasons[reason]);
    expect(second!.textContent).toBe(`Account two: ${supply.overview.notInServiceReasons.ENFORCEMENT_HOLD}`);
  });

  it('explains a zero expense only when something was paid', () => {
    const zero = '0.000000000';
    view(<AccountFigures data={economics({ recognizedExpense: zero, landedCost: '240.000000000' })} />);
    expect(screen.getByText(analytics.common.notYetRecognized)).toBeTruthy();
    expect(screen.getAllByTitle(`${zero} USD`).length).toBeGreaterThan(0);
    cleanup();
    view(<AccountFigures data={economics()} />);
    expect(screen.queryByText(analytics.common.notYetRecognized)).toBeNull();
    cleanup();
    view(<AccountFigures data={economics({ recognizedExpense: zero, landedCost: null, purchaseCost: null })} />);
    expect(screen.queryByText(analytics.common.notYetRecognized)).toBeNull();
  });
});

describe('planning rate form', () => {
  const rate = analytics.rate;
  const term = {
    id: 't1', accountId: 'a1', agreementId: 'g1', sequence: 1, startsAt: '2020-01-01T00:00:00.000Z', endsAt: '2099-01-01T00:00:00.000Z',
    purchasedAt: '2020-01-01T00:00:00.000Z', currency: 'USD', rateToUsd: '1', price: '20', procurementTax: '0', initialVerification: '0',
    repeatedVerification: '0', otherCosts: '0', landedCost: '20.000000000', currentLandedCost: '20.000000000', reference: null, note: null,
    createdByUserId: 'u', createdAt: '2020-01-01T00:00:00.000Z',
  };
  const me = { user: { id: 'u', email: 'o@mock.test', name: 'Op', locale: 'en', isPlatformOperator: true }, memberships: [], activeWorkspaceId: null, csrfToken: 'x', mode: 'demo' };
  const server = (post: () => Response, posted: unknown[], terms: unknown[] = [term]) => async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/me')) return new Response(JSON.stringify({ data: me }));
    if (url.includes('/terms')) return new Response(JSON.stringify({ data: terms }));
    if (url.includes('supply/cost-rates') && init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)));
      return post();
    }
    return emptyList(url);
  };
  const created = () => new Response(JSON.stringify({ data: [] }));
  const open = async () => {
    await vi.waitFor(() => expect((screen.getByTestId('set-rate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('set-rate'));
  };
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const publish = () => fireEvent.submit(screen.getByTestId('rate-form'));

  const prices = (input: string) => ({ input, cachedInput: '0.000000000', cacheWrite: '0.000000000', output: '2.000000000' });
  const stored = (modelId: string | null, overflow: string | null, extra: object = {}) => ({
    id: `r-${modelId}`, versionId: 'v1', accountId: 'a1', modelId, unitCosts: prices('1.000000000'), incrementalUnitCosts: prices('0.000000000'),
    overflowUnitCosts: overflow === null ? null : prices(overflow), overridden: false,
    inputs: { termId: 't1', landedCost: '20.000000000', allowance: '1000', allowanceUnit: 'TOKENS_TOTAL', targetUtilizationBps: 8000 },
    validFrom: '2026-01-01T00:00:00.000Z', current: true, note: null, createdByUserId: 'u', createdAt: '2026-01-01T00:00:00.000Z', ...extra,
  });
  const withRates = (rows: unknown[], post: () => Response, posted: unknown[]) => async (url: string, init?: RequestInit) =>
    url.includes('supply/cost-rates') && init?.method !== 'POST' ? new Response(JSON.stringify({ data: rows, nextCursor: null })) : server(post, posted)(url, init);

  describe.each([
    ['en', analytics],
    ['fa', analyticsFa],
  ] as const)('metered overflow rates (%s)', (locale, text) => {
    const words = text.rate;
    const field = (key: 'input' | 'cachedInput' | 'cacheWrite' | 'output', index = 0) => screen.getAllByLabelText(text.prices[key])[index] as HTMLInputElement;
    const fill = (values: [string, string, string, string]) =>
      (['input', 'cachedInput', 'cacheWrite', 'output'] as const).forEach((key, i) => fireEvent.change(field(key), { target: { value: values[i] } }));
    const start = async () => {
      await open();
      type(words.allowance, '100');
      type(words.target, '80');
    };

    it('sends the rates that were entered, and nothing when the seller does not charge beyond', async () => {
      const posted: Record<string, unknown>[] = [];
      view(<MissingRate accountId="a1" />, server(created, posted), locale);
      await start();
      expect(screen.getByText(words.overflowHint)).toBeTruthy();
      publish();
      await vi.waitFor(() => expect(posted).toHaveLength(1));
      expect(posted[0]).not.toHaveProperty('overflowUnitCosts');
      cleanup();
      view(<MissingRate accountId="a1" />, server(created, posted), locale);
      await start();
      fireEvent.click(screen.getByLabelText(words.hasOverflow));
      fill(['3', '0', '0', '۶٫۵']);
      publish();
      await vi.waitFor(() => expect(posted).toHaveLength(2));
      expect(posted[1]!.overflowUnitCosts).toEqual({ input: '3.000000000', cachedInput: '0.000000000', cacheWrite: '0.000000000', output: '6.500000000' });
    });

    it('starts from the rates in force, also of a model with a rate of its own', async () => {
      const posted: Record<string, unknown>[] = [];
      view(<PlanningRates accountId="a1" />, withRates([stored(null, '3.000000000'), stored('m1', '5.000000000'), stored('m2', '3.000000000')], created, posted), locale);
      await start();
      expect((screen.getByLabelText(words.hasOverflow) as HTMLInputElement).checked).toBe(true);
      expect(field('input', 0).value).toBe('0.000000000'); // The account also has an output fee.
      expect(field('input', 1).value).toBe('3.000000000');
      expect(field('input', 2).value).toBe('5.000000000');
      publish();
      await vi.waitFor(() => expect(posted).toHaveLength(1));
      expect(posted[0]).toMatchObject({
        overflowUnitCosts: prices('3.000000000'),
        // m2 costs what the account does, so it needs no row.
        models: [{ modelId: 'm1', overflowUnitCosts: prices('5.000000000') }],
      });
    });

    it('preserves model-only scope, stated rates and fees on later pages when republishing', async () => {
      const posted: Record<string, unknown>[] = [];
      const first = stored('m1', null);
      const second = stored('m2', '5.000000000', { overridden: true, incrementalUnitCosts: prices('0.500000000') });
      view(<PlanningRates accountId="a1" />, async (url: string, init?: RequestInit) => {
        if (url.includes('supply/cost-rates') && init?.method !== 'POST') {
          const more = url.includes('cursor=next');
          return new Response(JSON.stringify({ data: [more ? second : first], nextCursor: more ? null : 'next' }));
        }
        return server(created, posted)(url, init);
      }, locale);
      await open();
      publish();
      await vi.waitFor(() => expect(posted).toHaveLength(1));
      expect(posted[0]).toMatchObject({
        allModels: false, allowance: '1000', targetUtilizationBps: 8000,
        models: [
          { modelId: 'm1' },
          { modelId: 'm2', unitCosts: prices('1.000000000'), incrementalUnitCosts: prices('0.500000000'), overflowUnitCosts: prices('5.000000000') },
        ],
      });
    });

    it("shows the server's refusal on the overflow field", async () => {
      const refuse = () =>
        new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'x', details: { issues: [{ path: 'overflowUnitCosts.output', message: 'x' }] } } }), { status: 400 });
      view(<MissingRate accountId="a1" />, server(refuse, []), locale);
      await start();
      fireEvent.click(screen.getByLabelText(words.hasOverflow));
      fill(['1', '1', '1', '1']);
      publish();
      expect(await screen.findByText(words.badAmount)).toBeTruthy();
      expect(field('output').getAttribute('aria-invalid')).toBe('true');
      expect(field('input').getAttribute('aria-invalid')).not.toBe('true');
    });

    it('says that a rate is not set instead of showing a price of zero', async () => {
      view(<PlanningRates accountId="a1" />, withRates([stored(null, null)], created, []), locale);
      expect(await screen.findAllByText(text.economics.notSet)).toBeTruthy();
      expect(screen.getAllByText(text.economics.overflowRate).length).toBeGreaterThan(0);
    });
  });

  it('says plainly that an account without a rate cannot be routed, with the action beside it', async () => {
    view(<MissingRate accountId="a1" />, server(created, []));
    expect(await screen.findByText(rate.missing)).toBeTruthy();
    expect(await screen.findByTestId('set-rate')).toBeTruthy();
  });

  it('offers no form without a recorded term, and says why', async () => {
    view(<MissingRate accountId="a1" />, server(created, [], []));
    expect(await screen.findByText(rate.needsTerm)).toBeTruthy();
    expect(screen.queryByTestId('set-rate')).toBeNull();
  });

  it('starts from the newest term when none is running', async () => {
    const older = { ...term, id: 't-old', sequence: 1, startsAt: '2020-01-01T00:00:00.000Z', endsAt: '2020-02-01T00:00:00.000Z' };
    const newest = { ...term, id: 't-new', sequence: 2, startsAt: '2021-01-01T00:00:00.000Z', endsAt: '2021-02-01T00:00:00.000Z' };
    view(<MissingRate accountId="a1" />, server(created, [], [newest, older]));
    await open();
    expect((screen.getByLabelText(rate.term) as HTMLSelectElement).value).toBe('t-new');
  });

  it('marks what is missing or malformed and sends nothing', async () => {
    const posted: unknown[] = [];
    view(<MissingRate accountId="a1" />, server(created, posted));
    await open();
    type(rate.allowance, '0');
    type(rate.target, '120');
    publish();
    expect(await screen.findByText(rate.badAllowance)).toBeTruthy();
    expect(screen.getByText(rate.badTarget)).toBeTruthy();
    expect(screen.getByText(rate.checkFields)).toBeTruthy();
    expect(posted).toHaveLength(0);
  });

  it('sends the term, whole numbers, basis points and exact money strings', async () => {
    const posted: unknown[] = [];
    view(<MissingRate accountId="a1" />, server(created, posted));
    await open();
    type(rate.allowance, '۱۰۰۰۰۰۰۰۰۰');
    type(rate.target, '92.5');
    fireEvent.click(screen.getByLabelText(rate.hasFees));
    type(analytics.prices.input, '0.1');
    type(analytics.prices.cachedInput, '0');
    type(analytics.prices.cacheWrite, '0');
    type(analytics.prices.output, '1234.000000001');
    publish();
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({
      accountId: 'a1',
      termId: 't1',
      allowance: '1000000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 9250,
      incrementalUnitCosts: { input: '0.100000000', cachedInput: '0.000000000', cacheWrite: '0.000000000', output: '1234.000000001' },
      allModels: true,
      models: [],
    });
  });

  it("shows the server's refusal and keeps the form open", async () => {
    const refuse = () => new Response(JSON.stringify({ error: { code: 'TERM_HAS_NO_COST', message: 'x' } }), { status: 400 });
    view(<MissingRate accountId="a1" />, server(refuse, []));
    await open();
    type(rate.allowance, '100');
    type(rate.target, '80');
    publish();
    expect(await screen.findByText(rate.errors.TERM_HAS_NO_COST)).toBeTruthy();
    expect(screen.getByTestId('rate-form')).toBeTruthy();
  });

  it('says that the month is being closed and nothing was recorded, not the code', async () => {
    const busy = () => new Response(JSON.stringify({ error: { code: 'SUPPLY_EXPENSES_BUSY', message: 'x', details: { retryAfterSeconds: 60 } } }), { status: 409 });
    view(<MissingRate accountId="a1" />, server(busy, []));
    await open();
    type(rate.allowance, '100');
    type(rate.target, '80');
    publish();
    expect(await screen.findByText(rate.errors.SUPPLY_EXPENSES_BUSY)).toBeTruthy();
    expect(screen.getByTestId('rate-form').textContent).not.toContain('SUPPLY_EXPENSES_BUSY');
  });

  const zeros = { input: '0.000000000', cachedInput: '0.000000000', cacheWrite: '0.000000000', output: '0.000000000' };
  const marker = (current: boolean) => ({
    id: 'r1', versionId: 'v1', accountId: 'a1', modelId: SUPPLY_NO_RATE_MODEL_ID, unitCosts: zeros, incrementalUnitCosts: zeros, overridden: false,
    inputs: { termId: 't1', landedCost: '20.000000000', allowance: '1000', allowanceUnit: 'TOKENS_TOTAL', targetUtilizationBps: 8000 },
    validFrom: '2026-01-01T00:00:00.000Z', current, note: 'x', createdByUserId: 'u', createdAt: '2026-01-01T00:00:00.000Z',
  });
  const marked = (current: boolean) => async (url: string, init?: RequestInit) =>
    url.includes('supply/cost-rates') ? new Response(JSON.stringify({ data: [marker(current)], nextCursor: null })) : server(created, [])(url, init);

  it('treats the (no rate) row in force as no rate: warning, sentence and action, never a price', async () => {
    view(<><MissingRate accountId="a1" /><PlanningRates accountId="a1" /></>, marked(true));
    expect(await screen.findByTestId('missing-rate')).toBeTruthy();
    expect(await screen.findAllByText(rate.noRateRow)).toBeTruthy();
    expect(screen.getAllByTestId('set-rate').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain(SUPPLY_NO_RATE_MODEL_ID);
    expect(document.body.textContent).not.toContain('$0.00');
  });

  it('does not say of an older (no rate) row that the account cannot be routed now', async () => {
    view(<PlanningRates accountId="a1" />, marked(false));
    expect(await screen.findAllByText(rate.noRatePast)).toBeTruthy();
    expect(screen.queryByText(rate.noRateRow)).toBeNull();
  });

  it('keeps the stated rates and speaks only of the other models when the marker stands beside them', async () => {
    const price = { input: '1.000000000', cachedInput: '1.000000000', cacheWrite: '1.000000000', output: '2.000000000' };
    const stated = { ...marker(true), id: 'r2', modelId: 'm1', unitCosts: price, overridden: true };
    view(<><MissingRate accountId="a1" /><PlanningRates accountId="a1" /></>, async (url: string, init?: RequestInit) =>
      url.includes('supply/cost-rates')
        ? new Response(JSON.stringify({ data: [marker(true), stated], nextCursor: null }))
        : server(created, [])(url, init),
    );
    expect(await screen.findAllByText(rate.noRateOthers)).toBeTruthy();
    expect(screen.queryByText(rate.noRateRow)).toBeNull();
    expect(screen.queryByTestId('missing-rate')).toBeNull();
    expect(await screen.findByTestId('set-rate')).toBeTruthy();
    expect(document.body.textContent).toContain('$2.00');
  });

  const later = { ...term, id: 't-next', sequence: 2, startsAt: '2098-03-05T12:00:00.000Z', endsAt: '2098-04-05T12:00:00.000Z' };
  const after = { ...term, id: 't-after', sequence: 3, startsAt: '2098-05-05T12:00:00.000Z', endsAt: '2098-06-05T12:00:00.000Z' };

  it('explains the term rule, keeps the running term selected and names the next one', async () => {
    view(<MissingRate accountId="a1" />, server(created, [], [after, later, term]));
    await open();
    expect((screen.getByLabelText(rate.term) as HTMLSelectElement).value).toBe('t1');
    expect(screen.getByText(rate.termHint)).toBeTruthy();
    expect(screen.getByText(rate.validFromHint)).toBeTruthy();
    expect(screen.getByTestId('next-term').textContent).toBe(rate.nextTerm.replace('{date}', formatCalendarDate(later.startsAt, 'en')));
  });

  it('names no next term when none is waiting', async () => {
    view(<MissingRate accountId="a1" />, server(created, []));
    await open();
    expect(screen.queryByTestId('next-term')).toBeNull();
  });

  it.each([
    ['the start of the term when the server gives it', { field: 'validFrom', termStartsAt: later.startsAt }, rate.errors.beforeTerm.replace('{date}', formatDateTime(later.startsAt, 'en'))],
    ['the past otherwise', { field: 'validFrom' }, rate.errors.pastStart],
  ])('says at the start field that a rate cannot begin before %s', async (_, details, sentence) => {
    const refuse = () => new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'x', details } }), { status: 400 });
    view(<MissingRate accountId="a1" />, server(refuse, []));
    await open();
    type(rate.allowance, '100');
    type(rate.target, '80');
    publish();
    expect((await screen.findByText(sentence)).id).toBe('rate-from-error');
  });

  const covered = (field: string, termId: string) => () =>
    new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'x', details: { field, termId, termStartsAt: later.startsAt } } }), { status: 400 });
  const otherTerm = rate.errors.otherTerm.replace('{date}', formatDateTime(later.startsAt, 'en'));

  it.each([
    ['validFrom', 'rate-from-error'],
    ['termId', 'rate-term-error'],
  ])('says at the %s field that another term covers the moment, and selects it on request', async (field, id) => {
    view(<MissingRate accountId="a1" />, server(covered(field, 't-next'), [], [later, term]));
    await open();
    type(rate.allowance, '100');
    type(rate.target, '80');
    publish();
    expect((await screen.findByText(otherTerm)).id).toBe(id);
    expect(screen.queryByText(rate.badTerm)).toBeNull();
    expect(screen.queryByText(rate.errors.pastStart)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: rate.selectTerm }));
    expect((screen.getByLabelText(rate.term) as HTMLSelectElement).value).toBe('t-next');
    expect(screen.queryByText(otherTerm)).toBeNull();
  });

  it('offers no selection for a covering term that is not in the list', async () => {
    view(<MissingRate accountId="a1" />, server(covered('termId', 't-unknown'), []));
    await open();
    type(rate.allowance, '100');
    type(rate.target, '80');
    publish();
    expect(await screen.findByText(otherTerm)).toBeTruthy();
    expect(screen.queryByRole('button', { name: rate.selectTerm })).toBeNull();
  });

  it('repeats the chosen term as a line for narrow screens only', async () => {
    view(<MissingRate accountId="a1" />, server(created, [], [later, term]));
    await open();
    const line = () => screen.getByTestId('chosen-term');
    const selected = () => (screen.getByLabelText(rate.term) as HTMLSelectElement).selectedOptions[0]!.textContent;
    expect(line().textContent).toBe(selected());
    expect(line().className).toContain('sm:hidden');
    fireEvent.change(screen.getByLabelText(rate.term), { target: { value: 't-next' } });
    expect(line().textContent).toBe(selected());
  });

  it.each(['fa', 'en'] as const)('shows the entered start in the Persian calendar only in Persian (%s)', async (locale) => {
    vi.stubGlobal('fetch', vi.fn(server(created, [])));
    const fa = await import('../messages/fa/supply-analytics.json');
    const messages = locale === 'fa' ? fa.default : analytics;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NextIntlClientProvider locale={locale} messages={{ common, errors, supply, 'supply-analytics': messages }} timeZone="UTC">
          <MissingRate accountId="a1" />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    await open();
    expect(screen.queryByTestId('valid-from-local')).toBeNull();
    type(messages.rate.validFrom, '2030-03-21T10:30');
    if (locale === 'en') return expect(screen.queryByTestId('valid-from-local')).toBeNull();
    const moment = formatDateTime(new Date('2030-03-21T10:30').toISOString(), 'fa');
    expect(moment).toContain('۱۴۰۹');
    expect(screen.getByTestId('valid-from-local').textContent).toBe(messages.rate.validFromLocal.replace('{moment}', moment));
  });

  it('changes nothing when the second-factor step is cancelled', async () => {
    const posted: unknown[] = [];
    const stepUp = () => new Response(JSON.stringify({ error: { code: 'SECOND_FACTOR_STEP_UP', message: 'x' } }), { status: 403 });
    view(
      <>
        <StepUpDialog />
        <MissingRate accountId="a1" />
      </>,
      server(stepUp, posted),
    );
    await open();
    type(rate.allowance, '100');
    type(rate.target, '80');
    publish();
    await screen.findByTestId('step-up-code');
    const dialogs = screen.getAllByRole('dialog', { hidden: true });
    fireEvent.click(within(dialogs.find((d) => d.contains(screen.getByTestId('step-up-code')))!).getByRole('button', { name: common.close, hidden: true }));
    expect(await screen.findByText(errors.SECOND_FACTOR_STEP_UP)).toBeTruthy();
    expect(posted).toHaveLength(1);
    expect((screen.getByLabelText(rate.allowance) as HTMLInputElement).value).toBe('100');
  });
});

describe('a link to an account on the economics page itself', () => {
  it('selects the linked account while mounted, after the operator picked another one', async () => {
    vi.stubGlobal('fetch', vi.fn(emptyList));
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const rows = ['a1', 'a2'].map((id) => ({ id, displayName: `Account ${id}`, providerId: 'p1' }));
    client.setQueryData([...KEY, 'accounts', {}], { rows, more: false });
    const tree = () => (
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={{ common, errors, supply, 'supply-analytics': analytics }} timeZone="UTC">
          <PerAccount />
        </NextIntlClientProvider>
      </QueryClientProvider>
    );
    const picker = () => screen.getByLabelText(analytics.economics.account) as HTMLSelectElement;
    address.query = '';
    const page = render(tree());
    expect(picker().value).toBe('a1');
    expect(scrolled).not.toHaveBeenCalled();
    const follow = (query: string) => {
      address.query = query;
      page.rerender(tree());
    };

    follow('account=a2');
    await vi.waitFor(() => expect(picker().value).toBe('a2'));
    expect(scrolled).toHaveBeenCalledTimes(1);

    // The parameter is consumed; the operator's later choice stands.
    follow('');
    fireEvent.change(picker(), { target: { value: 'a1' } });
    follow('');
    expect(picker().value).toBe('a1');

    follow('account=a2');
    await vi.waitFor(() => expect(picker().value).toBe('a2'));
    expect(scrolled).toHaveBeenCalledTimes(2);
  });
});

describe('quota labels in words', () => {
  it.each([
    ['Synthetic demo: requests_hourly', analytics.quota.demoLabel.replace('{name}', analytics.quota.keys.requests_hourly)],
    ['Weekly TOKENS_INPUT cap', `Weekly ${supply.values.TOKENS_INPUT} cap`],
    ['five_hour_window', 'five hour window'],
    ['API plan of the supplier', 'API plan of the supplier'],
  ])('%s', (label, shown) => {
    view(<QuotaTable windows={[window({ label })]} owner={() => 'x'} cards />);
    expect(screen.getByText(shown)).toBeTruthy();
  });
});
