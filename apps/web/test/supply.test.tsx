// @vitest-environment jsdom
import { createRoutingPolicySchema, quotaWindowSchema, routingPlanSchema, supplyAccountSchema, supplyBulkSchema, supplyOverviewSchema, SUPPLY_NOT_IN_SERVICE_REASONS, SUPPLY_NO_RATE_MODEL_ID, type QuotaWindowDto,
  resolveCapacityReservationSchema,
} from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SupplyAccountDto } from '@muxai/contracts';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import supply from '../messages/en/supply.json';
import notifications from '../messages/en/notifications.json';
import notificationsFa from '../messages/fa/notifications.json';
import { bulkBody } from '../src/features/admin/supply/bulk.tsx';
import { NotInService, OverviewView } from '../src/features/admin/supply/overview-screen.tsx';
import supplyFa from '../messages/fa/supply.json';
import { reservationResolution } from '../src/features/admin/supply/capacity-operations.tsx';
import { RowResults } from '../src/features/admin/supply/row-results.tsx';
import { PlanView } from '../src/features/admin/supply/plan-view.tsx';
import { PlanningRateNotice } from '../src/features/admin/supply/planning-rate-link.tsx';
import { policyConfig } from '../src/features/admin/supply/routing-screen.tsx';
import { useNotificationText } from '../src/features/notifications/notification-text.ts';
import { ApiError } from '../src/lib/api/client.ts';
import { useErrorMessage } from '../src/lib/errors.ts';
import { QuotaCell } from '../src/features/admin/supply/accounts-screen.tsx';
import { QuotaBar } from '../src/features/admin/supply/quota-bar.tsx';
import { bucketOf, tightestByBucket, usedBps } from '../src/features/admin/supply/quota.ts';
import { Gate } from '../src/features/admin/supply/shared.tsx';
import { quotaFormSchema, QuotaDefinitions } from '../src/features/admin/supply/quota-admin.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = (children: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={{ common, errors, supply, notifications }} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

const window = (extra: Partial<QuotaWindowDto> = {}) =>
  quotaWindowSchema.parse({
    definitionId: 'q1',
    scope: 'ACCOUNT',
    scopeId: 'a1',
    unit: 'REQUESTS',
    windowKind: 'FIXED',
    renews: true,
    windowSeconds: null,
    calendarUnit: null,
    modelIds: null,
    label: null,
    allowance: '1000',
    usableAllowance: '1000',
    consumed: '200',
    reserved: '50',
    available: '750',
    windowStart: '2026-12-23T00:00:00.000Z',
    windowEnd: '2026-12-23T05:00:00.000Z',
    nextResetAt: '2026-12-23T05:00:00.000Z',
    lastSyncAt: null,
    lastSyncSource: null,
    overflowMetered: false,
    usageSource: 'MEASURED',
    confidence: 'HIGH',
    stale: false,
    exhaustedUntil: null,
    ...extra,
  });

describe('quota windows', () => {
  it('buckets a window by its defined size or calendar unit before the period now running', () => {
    // A rolling week that began minutes ago is still weekly; a calendar month of any length is monthly.
    expect(bucketOf(window({ windowSeconds: 7 * 86_400 }))).toBe('weekly');
    expect(bucketOf(window({ windowKind: 'CALENDAR', calendarUnit: 'MONTH' }))).toBe('monthly');
  });

  it('sorts windows into short, weekly and monthly and keeps the fullest of each', () => {
    const weekly = window({ definitionId: 'w', windowEnd: '2026-12-30T00:00:00.000Z' });
    const monthly = window({ definitionId: 'm', windowEnd: '2027-01-23T00:00:00.000Z' });
    const full = window({ definitionId: 'full', consumed: '900' });
    expect(bucketOf(weekly)).toBe('weekly');
    expect(bucketOf(monthly)).toBe('monthly');
    const result = tightestByBucket([window(), full, weekly, monthly]);
    expect(result.short?.definitionId).toBe('full');
    expect(result.weekly?.definitionId).toBe('w');
    expect(result.monthly?.definitionId).toBe('m');
  });

  it('counts reservations, stays exact for large numbers and treats a zero allowance as full', () => {
    expect(usedBps(window())).toBe(2500);
    expect(usedBps(window({ allowance: '900000000000000000', consumed: '450000000000000000', reserved: '0' }))).toBe(5000);
    expect(usedBps(window({ allowance: '0' }))).toBe(10_000);
  });

  it('marks an estimate differently from a measured figure', () => {
    view(
      <>
        <QuotaBar window={window()} />
        <QuotaBar window={window({ usageSource: 'ESTIMATED', confidence: 'LOW' })} />
      </>,
    );
    const [measured, estimated] = screen.getAllByTestId('quota-bar');
    expect(measured!.getAttribute('data-estimate')).toBe('false');
    expect(measured!.textContent).toContain(supply.values.MEASURED);
    expect(estimated!.getAttribute('data-estimate')).toBe('true');
    expect(estimated!.textContent).toContain('≈');
    expect(estimated!.textContent).toContain(supply.values.ESTIMATED);
  });

  it('says "not available yet" when there is no quota endpoint, with no figure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 })),
    );
    const account = { id: 'a1' } as ReturnType<typeof supplyAccountSchema.parse>;
    view(<QuotaCell account={account} bucket="short" />);
    expect(await screen.findByText(supply.quota.notAvailable)).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

describe('server-driven actions', () => {
  it('disables a refused action and states the reason with translated parameters', () => {
    view(
      <Gate
        actions={[{ action: 'approve', allowed: false, disabledReason: { code: 'AGREEMENT_STATUS', params: { status: 'DRAFT' } } }]}
        action="approve"
        label="Approve"
      >
        <button>live</button>
      </Gate>,
    );
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Not possible while the agreement is Draft.')).toBeTruthy();
    expect(screen.queryByText('live')).toBeNull();
  });

  it('shows nothing for an action the server does not list', () => {
    const { container } = view(
      <Gate actions={[]} action="approve" label="Approve">
        <button>live</button>
      </Gate>,
    );
    expect(container.textContent).toBe('');
  });
});

describe('wave 2', () => {
  it('builds each bulk request so that the contract accepts it', () => {
    const form = { poolId: 'p1', weight: '۲', priority: '5', to: 'MAINTENANCE', reason: 'planned work', warningDays: '7, 1' };
    for (const action of ['enable_routing', 'disable_routing', 'add_to_pool', 'remove_from_pool', 'transition', 'archive', 'set_warning_days']) {
      expect(supplyBulkSchema.safeParse(bulkBody({ ...form, action }, ['a1', 'a2'])).success, action).toBe(true);
    }
    expect(bulkBody({ action: 'set_warning_days', warningDays: '' }, ['a1'])).toMatchObject({ warningDays: null });
  });

  it('names each refused row and translates its code', () => {
    view(<RowResults rows={[{ row: 1, ok: false, code: 'SECRET_NOT_ALLOWED', field: 'notes' }]} />);
    const text = screen.getByTestId('row-results').textContent;
    expect(text).toContain(supply.rowCodes.SECRET_NOT_ALLOWED);
    expect(text).toContain('notes');
  });

  it('says a margin and unknown capacity are not available instead of showing zero', () => {
    const money = '0.000000000';
    const data = supplyOverviewSchema.parse({
      asOf: '2026-12-23T10:00:00.000Z',
      accounts: {
        active: 0,
        notInService: [{ accountId: 'a1', accountName: 'Plan 1', reasons: ['ROUTING_OFF', 'AGREEMENT_SUSPENDED'] }],
        expiring: 0,
        degraded: 0,
        degradedAccountIds: [],
      },
      capacity: null,
      month: {
        from: '2026-12-01T00:00:00.000Z',
        procurementPaid: money,
        recognizedExpense: money,
        incrementalExpense: money,
        attributedNetRevenue: money,
        promoUsage: money,
        subscriptionUsageValue: money,
        grossProfit: money,
        grossMarginBps: null,
        pendingCostRecords: 0,
        consumedTokens: '0',
        grossProfitBasis: 'BEFORE_UNUSED_CAPACITY_COST',
        usageSource: 'ESTIMATED',
        confidence: 'LOW',
        unknownUsageAttempts: 0,
        costPerMillionTokens: null,
        revenuePerMillionTokens: null,
      },
      forecast: { basis: 'TRAILING_DAILY_AVERAGE', capacityReserve: [] },
    });
    view(<OverviewView data={data} />);
    expect(screen.getByText(supply.overview.noMargin)).toBeTruthy();
    expect(screen.getByText(supply.overview.capacityUnknown)).toBeTruthy();
    expect(screen.getByText(supply.overview.beforeUnused)).toBeTruthy();
    const left = screen.getByTestId('not-in-service').textContent;
    expect(left).toContain(supply.overview.notInServiceReasons.ROUTING_OFF);
    expect(left).toContain(supply.overview.notInServiceReasons.AGREEMENT_SUSPENDED);
    expect(left).toContain('Plan 1');
    // The reason stands with the capacity figures and with the days of cover too.
    const summaries = screen.getAllByTestId('not-in-service-summary');
    expect(summaries).toHaveLength(2);
    for (const line of summaries) expect(line.textContent).toContain(supply.overview.notInServiceReasons.ROUTING_OFF);
    expect(screen.getByText(supply.overview.paceInServiceOnly)).toBeTruthy();
  });

  it.each(['supply.rates_republished', 'supply.stated_rate_kept', 'supply.no_rate_after_term'])('words %s in both languages', (kind) => {
    function Text() {
      const text = useNotificationText();
      return <p>{text({ kind, params: { accountName: 'Plan 1' } })}</p>;
    }
    view(<Text />);
    expect(screen.getByText(/Plan 1/).textContent).not.toContain(kind);
    // Stated rates may stand beside the marker, so only models without one are said to be blocked.
    if (kind === 'supply.no_rate_after_term') expect(screen.getByText(/models without a stated rate cannot be routed/)).toBeTruthy();
    const name = kind.split('.')[1]!;
    for (const messages of [notifications, notificationsFa]) {
      expect((messages.kinds.supply as Record<string, string>)[name]).toContain('{accountName}');
    }
  });

  it('words the supplier expiry notification', () => {
    function Text() {
      const text = useNotificationText();
      return <p>{text({ kind: 'supply.expiring', params: { accountName: 'Plan 1', daysLeft: 3, expiresAt: '2026-12-26T00:00:00.000Z' } })}</p>;
    }
    view(<Text />);
    expect(screen.getByText(/Supplier subscription Plan 1 ends in 3 days/)).toBeTruthy();
  });
});

describe('capacity operations', () => {
  it('sends figures only for confirmed usage, as the contract expects', () => {
    const kept = reservationResolution({ outcome: 'KEEP_ESTIMATE', reason: 'no better figure', inputTokens: '5' });
    expect(kept).toEqual({ outcome: 'KEEP_ESTIMATE', reason: 'no better figure' });
    const confirmed = reservationResolution({ outcome: 'CONFIRM_USAGE', reason: 'read at supplier', requests: '1', inputTokens: '۱۲۰', outputTokens: '40' });
    expect(resolveCapacityReservationSchema.parse(confirmed)).toMatchObject({ inputTokens: 120, outputTokens: 40, images: 0 });
    expect(resolveCapacityReservationSchema.safeParse(reservationResolution({ outcome: 'CONFIRM_USAGE', reason: 'x' })).success).toBe(false);
  });

  it('words an exchange rate notification with and without a date', () => {
    function Text({ params }: { params: Record<string, string> }) {
      const text = useNotificationText();
      return <p>{text({ kind: 'billing.exchange_rate_expired', params })}</p>;
    }
    view(<Text params={{}} />);
    expect(screen.getByText(notifications.undatedRate)).toBeTruthy();
    cleanup();
    view(<Text params={{ expiresAt: '2026-12-26T00:00:00.000Z' }} />);
    expect(screen.getByText(/The exchange rate expired on/)).toBeTruthy();
  });
});

describe('a month that is being closed', () => {
  it('is worded, not shown as a raw conflict', () => {
    function Message() {
      return <p>{useErrorMessage()(new ApiError(409, 'SUPPLY_EXPENSES_BUSY', 'x', { retryAfterSeconds: 60 }))}</p>;
    }
    view(<Message />);
    expect(screen.getByText(/month is being closed/)).toBeTruthy();
  });
});

describe('refusals', () => {
  it('says why in words, and does not hide a conflict it has no words for', () => {
    function Message({ error }: { error: unknown }) {
      return <p>{useErrorMessage()(error)}</p>;
    }
    view(<Message error={new ApiError(409, 'SUPPLY_ACTION_REFUSED', 'x', { reason: { code: 'POOL_SERVES_NO_MODEL' } })} />);
    expect(screen.getByText(supply.reasons.POOL_SERVES_NO_MODEL)).toBeTruthy();
    cleanup();
    view(<Message error={new ApiError(409, 'SOME_NEW_CONFLICT', 'x')} />);
    expect(screen.getByText(/SOME_NEW_CONFLICT/)).toBeTruthy();
  });
});

describe('capacity refusals', () => {
  it('says until when a used-up limit cannot be archived', () => {
    function Message() {
      return <p>{useErrorMessage()(new ApiError(409, 'LIMIT_EXHAUSTED', 'x', { until: '2026-12-24T10:00:00.000Z' }))}</p>;
    }
    view(<Message />);
    expect(screen.getByText(/can be archived after .*2026/)).toBeTruthy();
  });

  it('links a refused result row to the subscription it names', () => {
    view(<RowResults rows={[{ row: 1, ok: false, code: 'REFERENCE_TAKEN', accountId: 'acc_09' }]} />);
    expect(screen.getByTestId('refusal-account').getAttribute('href')).toContain('account=acc_09');
  });
});

describe('routing', () => {
  it('sends only the settings the chosen strategy uses', () => {
    const form = { weight_capacity: '30', weight_cost: '25', weight_reliability: '20', weight_latency: '15', weight_expiry: '10', tolerance: '5', allowFallback: true, minMarginBps: '', maxLatencyMs: '۵۰۰۰' };
    expect(policyConfig({ ...form, strategy: 'ROUND_ROBIN' })).toEqual({ constraints: { maxLatencyMs: 5000 } });
    const composite = createRoutingPolicySchema.safeParse({ scope: 'POOL', scopeId: 'p1', strategy: 'SMART_COMPOSITE', config: policyConfig({ ...form, strategy: 'SMART_COMPOSITE' }) });
    expect(composite.success).toBe(true);
    const hybrid = createRoutingPolicySchema.safeParse({ scope: 'MODEL', scopeId: 'm1', strategy: 'API_PREFERRED', config: policyConfig({ ...form, strategy: 'API_PREFERRED' }) });
    expect(hybrid.success).toBe(true);
  });

  it('shows each refused candidate with its reason and agreement clause', () => {
    const plan = routingPlanSchema.parse({
      modelPolicy: { policyId: null, version: null, strategy: 'SUBSCRIPTION_PREFERRED' },
      poolPolicies: [],
      candidates: [
        {
          routeId: 'r1', providerId: 'pr1', accountId: 'a1', poolId: 'p1', supplyType: 'SUBSCRIPTION_CAPACITY',
          eligible: false, reason: 'agreement_scope', clause: 'api_distribution', rank: null, score: null, skipped: null,
          providerName: 'Synthetic connection', accountName: 'Plan 1', utilizationBps: null, remainingRequests: null, inFlight: 0,
          latencyMs: null, recentAttempts: 0, recentFailures: 0, termEndsAt: null, synthetic: true,
        },
      ],
      distribution: [],
      marginGuard: 'unknown',
      routable: false,
    });
    view(<PlanView plan={plan} />);
    const text = screen.getByTestId('routing-plan').textContent;
    expect(text).toContain(supply.plan.notRoutable);
    expect(text).toContain('agreement clause: API distribution');
    expect(text).toContain(supply.plan.synthetic);
    expect(text).toContain(supply.plan.marginUnknown);

    // An account refused for lack of a planning rate carries the way to set one.
    cleanup();
    view(<PlanView plan={{ ...plan, candidates: [{ ...plan.candidates[0]!, reason: 'cost_unknown', clause: null }] }} />);
    expect(screen.getAllByRole('link', { name: supply.planningRate.set })[0]!.getAttribute('href')).toBe('/en/admin/supply/economics?account=a1');
  });
});

describe('quota definition actions', () => {
  it('offers editing under the action name the API sends', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      new Response(
        JSON.stringify(
          String(url).includes('quota-definitions')
            ? {
                data: [
                  {
                    id: 'q1', scope: 'ACCOUNT', scopeId: 'a1', unit: 'REQUESTS', modelIds: [], coefficients: {}, modelMultipliers: {},
                    window: { kind: 'FIXED', seconds: 3600, anchorAt: '2026-12-23T00:00:00.000Z', renews: true },
                    overflowMetered: false, reportToleranceBps: 100,
                    allowance: '100', supplierKey: null, label: 'Plan window', syncExpected: false, staleAfterSeconds: null,
                    stalePolicy: 'REDUCE_WHEN_STALE', safetyMarginBps: 2000, createdAt: '2026-12-23T00:00:00.000Z',
                    updatedAt: '2026-12-23T00:00:00.000Z', archivedAt: null,
                    allowedActions: ['update', 'archive'].map((action) => ({ action, allowed: true })),
                  },
                ],
                nextCursor: null,
              }
            : { data: [], nextCursor: null },
        ),
      ),
    );
    view(<QuotaDefinitions scope="ACCOUNT" scopeId="a1" />);
    expect((await screen.findAllByRole('button', { name: supply.common.edit })).length).toBeGreaterThan(0);
  });
});

describe('not-in-service reasons', () => {
  it('has a label for every reason of the contract in both languages', () => {
    for (const messages of [supply, supplyFa]) {
      const labels: Record<string, string> = messages.overview.notInServiceReasons;
      for (const code of [...SUPPLY_NOT_IN_SERVICE_REASONS, 'other']) expect(labels[code], code).toBeTruthy();
    }
  });

  it('words the pool, connection and rate reasons and links to where each is fixed', () => {
    const rows = [
      { accountId: 'a1', accountName: 'Plan 1', reasons: ['NO_PLANNING_RATE'] },
      { accountId: 'a2', accountName: 'Plan 2', reasons: ['NO_ACTIVE_POOL'] },
      { accountId: 'a3', accountName: 'Plan 3', reasons: ['CONNECTION_DISABLED'] },
    ];
    view(<NotInService rows={rows} list />);
    const [rate, pool, connection] = screen.getByTestId('not-in-service').querySelectorAll('li');
    const reasons = supply.overview.notInServiceReasons;
    expect(rate!.textContent).toContain(reasons.NO_PLANNING_RATE);
    expect(pool!.textContent).toContain(reasons.NO_ACTIVE_POOL);
    expect(connection!.textContent).toContain(reasons.CONNECTION_DISABLED);
    const links = (row: Element) => [...row.querySelectorAll('a')].slice(1).map((a) => a.getAttribute('href'));
    expect(links(rate!)).toEqual(['/en/admin/supply/economics?account=a1']);
    expect(links(pool!)).toEqual(['/en/admin/supply/pools']);
    expect(links(connection!)).toEqual([]);
  });

  it('words a reason it does not know yet instead of printing the code', () => {
    view(<NotInService rows={[{ accountId: 'a1', accountName: 'Plan 1', reasons: ['SOMETHING_NEW'] }]} list />);
    const text = screen.getByTestId('not-in-service').textContent;
    expect(text).toContain(supply.overview.notInServiceReasons.other);
    expect(text).not.toContain('SOMETHING_NEW');
  });
});

describe('quota form', () => {
  it('asks for the stale time when the supplier is expected to report', () => {
    const body = { scope: 'ACCOUNT', scopeId: 'a1', unit: 'REQUESTS', allowance: '10', window: { kind: 'ROLLING', seconds: 3600 }, syncExpected: true };
    const refused = quotaFormSchema.safeParse(body);
    expect(refused.success ? [] : refused.error.issues.map((i) => i.path.join('.'))).toEqual(['staleAfterSeconds']);
    expect(quotaFormSchema.safeParse({ ...body, staleAfterSeconds: 600 }).success).toBe(true);
  });
});

describe('an account without a planning rate', () => {
  const rates = (data: unknown[]) => vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data, nextCursor: null })));
  const account = { id: 'acc_1', archivedAt: null } as SupplyAccountDto;

  it('says what to do next and links to the economics page of that account', async () => {
    rates([]);
    view(<PlanningRateNotice account={account} />);
    const notice = await screen.findByTestId('planning-rate-missing');
    expect(notice.textContent).toContain(supply.planningRate.missing);
    expect(screen.getByRole('link', { name: supply.planningRate.set }).getAttribute('href')).toBe('/en/admin/supply/economics?account=acc_1');
  });

  it('claims nothing when the rates could not be read', async () => {
    const failing = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'INTERNAL', message: 'x' } }), { status: 500 }));
    vi.stubGlobal('fetch', failing);
    view(<PlanningRateNotice account={account} />);
    await vi.waitFor(() => expect(failing).toHaveBeenCalled());
    expect(screen.queryByTestId('planning-rate-missing')).toBeNull();
  });

  const zero = '0.000000000';
  const price = { input: zero, cachedInput: zero, cacheWrite: zero, output: zero };
  const row = (modelId: string) => ({
    id: modelId, versionId: 'v1', accountId: 'acc_1', modelId, unitCosts: price, incrementalUnitCosts: price, overridden: false,
    inputs: { termId: 't1', landedCost: zero, allowance: '0', allowanceUnit: 'REQUESTS', targetUtilizationBps: 8000 },
    validFrom: '2026-12-01T00:00:00.000Z', current: true, note: null, createdByUserId: 'u1', createdAt: '2026-12-01T00:00:00.000Z',
  });

  it('shows for an account whose only current row is the no-rate marker', async () => {
    rates([row(SUPPLY_NO_RATE_MODEL_ID)]);
    view(<PlanningRateNotice account={account} />);
    expect(await screen.findByTestId('planning-rate-missing')).toBeTruthy();
  });

  it('stays hidden when a model has a rate', async () => {
    const answered = vi.fn(async () => new Response(JSON.stringify({ data: [row(SUPPLY_NO_RATE_MODEL_ID), row('model-1')], nextCursor: null })));
    vi.stubGlobal('fetch', answered);
    view(<PlanningRateNotice account={account} />);
    await vi.waitFor(() => expect(answered).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 50));
    expect(screen.queryByTestId('planning-rate-missing')).toBeNull();
  });
});
