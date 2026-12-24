// @vitest-environment jsdom
import { accountQuotaSchema, supplierProfileSchema, supplyAccountServiceSchema, supplyConnectionSchema, supplyCostExposureSchema, supplyThreeWaySchema, type SupplierProfileDto, type SupplyAccountDto } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import common from '../messages/en/common.json';
import admin from '../messages/en/admin.json';
import adminFa from '../messages/fa/admin.json';
import notifications from '../messages/en/notifications.json';
import notificationsFa from '../messages/fa/notifications.json';
import errors from '../messages/en/errors.json';
import supply from '../messages/en/supply.json';
import cx from '../messages/en/supply-connections.json';
import supplyFa from '../messages/fa/supply.json';
import cxFa from '../messages/fa/supply-connections.json';
import { CONNECTION_CHECK_STATUSES, OVERAGE_CONTROL_GAPS } from '@muxai/contracts';
import { PROFILE_MISSING_FACTS, SUPPLY_INELIGIBILITY_REASONS, SUPPLY_REMEDIATIONS } from '@muxai/contracts';
import { CheckStatus } from '../src/features/admin/supply/check-status.tsx';
import { PolicyReview, QuotaOfAccount, bundleOnlySafe } from '../src/features/admin/supply/connection-screen.tsx';
import { ConnectionWizard } from '../src/features/admin/supply/connection-wizard.tsx';
import { ThreeWayResult } from '../src/features/admin/supply/three-way.tsx';
import { FailureText } from '../src/components/failure-text.tsx';
import { AccountActions } from '../src/features/admin/supply/account-actions.tsx';
import { ServicePanel, freshnessOf } from '../src/features/admin/supply/service-panel.tsx';

vi.mock('next/navigation', async (original) => ({ ...(await original<object>()), useRouter: () => ({ push: vi.fn() }), usePathname: () => '/en' }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = (children: React.ReactNode, locale: 'en' | 'fa' = 'en') =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === 'en' ? { common, errors, supply, 'supply-connections': cx } : { common, errors, supply: supplyFa, 'supply-connections': cxFa }}
        timeZone="UTC"
      >
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

const profile = (extra: Partial<SupplierProfileDto>): SupplierProfileDto =>
  supplierProfileSchema.parse({
    id: 'p-ok', version: 1, family: 'glm', channel: 'NEGOTIATED_CAPACITY', seller: 'Seller', product: 'Bundle', label: { en: 'Bundle', fa: 'بسته' },
    commercialUse: 'REQUIRES_AGREEMENT', notConnectable: null,
    modes: [{ mode: 'METERED', section: 'PROVIDERS', providerKind: 'zai' }, { mode: 'BUNDLE', section: 'SUPPLY', providerKind: null }],
    overage: 'UNKNOWN', supplierHardStopAvailable: false, credentialKinds: ['API_KEY'], regions: [], addressSource: 'AGREEMENT', models: [],
    usageReporting: { inResponse: true, inStream: true }, chargeUnits: ['REQUESTS'], reset: null, keysShareAccountQuota: true,
    missing: ['NO_PUBLIC_ADDRESS'], requires: ['A signed contract'], sources: [], notes: [], ...extra,
  });

describe('add connection wizard', () => {
  const profiles = [profile({}), profile({ id: 'p-no', label: { en: 'Coding plan', fa: 'طرح کدنویسی' }, commercialUse: 'INTERACTIVE_ONLY', notConnectable: { code: 'PROFILE_NOT_CONNECTABLE', params: { commercialUse: 'INTERACTIVE_ONLY' } } })];

  it('cannot choose an interactive product and says why', () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: [], nextCursor: null })));
    view(<ConnectionWizard profiles={profiles} />);
    const blocked = screen.getByRole('radio', { name: /Coding plan/ }) as HTMLInputElement;
    expect(blocked.disabled).toBe(true);
    expect(screen.getByText(supply.reasons.PROFILE_NOT_CONNECTABLE)).toBeTruthy();
  });

  it('sends metered to Providers, offers no credential for a portal login, and creates nothing early', () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: [], nextCursor: null })));
    view(<ConnectionWizard profiles={profiles} />);
    fireEvent.click(screen.getByRole('radio', { name: /^Bundle/ }));
    expect((screen.getByRole('radio', { name: new RegExp(cx.mode.METERED) }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('link', { name: cx.wizard.toProviders }).getAttribute('href')).toBe('/en/admin/providers');
    fireEvent.change(screen.getByLabelText(cx.access.label), { target: { value: 'PORTAL_LOGIN_ONLY' } });
    expect(screen.getByText(cx.access.pendingNote)).toBeTruthy();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    expect((screen.getByTestId('connection-create') as HTMLButtonElement).disabled).toBe(true);
  });
});

const connection = (gaps: string[] | null) =>
  supplyConnectionSchema.parse({
    id: 'c1', name: 'C', agreementId: 'a', agreementName: 'A', supplierId: 's', supplierName: 'S',
    profile: { id: 'p', version: 1, latestVersion: 1, label: { en: 'P', fa: 'پ' }, family: 'glm', channel: 'SYNTHETIC' },
    commercialMode: 'BUNDLE', accessMethod: 'PROGRAMMATIC_CREDENTIAL', supplyType: 'SUBSCRIPTION_CAPACITY', region: null, address: null,
    addressApproved: true, enabled: false, askSellerFor: [], models: [], accountCount: 1, createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z', allowedActions: [],
    policy: {
      agreementStatus: 'APPROVED', agreementInForce: true, validFrom: null, validTo: null, apiDistributionAllowed: true, studioUseAllowed: false,
      capacitySharing: 'NONE', customerScope: 'ANY', permittedSegments: [], permittedWorkspaceIds: [], dataRequirements: [],
      permittedRoutingStrategies: [], exclusiveUse: true, overage: 'UNKNOWN', supplierHardStopAvailable: false,
      overflow: { behaviour: 'BLOCKED', cap: null }, usageEvidence: 'RESPONSES', chargeUnits: ['REQUESTS'], keysShareAccountQuota: true,
      overageControl: [{ accountId: 'x', accountName: 'Acc', gaps, blocking: [] }],
    },
  });

describe('policy review', () => {
  it('calls bundle-only safe only for an empty list of gaps', () => {
    expect(bundleOnlySafe(connection([]))).toBe(true);
    expect(bundleOnlySafe(connection(null))).toBe(false);
    expect(bundleOnlySafe(connection(['NO_BOUNDING_QUOTA']))).toBe(false);
  });

  it('lists each gap with what closes it', () => {
    view(<PolicyReview connection={connection(['NO_BOUNDING_QUOTA'])} />);
    expect(screen.getByTestId('bundle-only').textContent).toBe(cx.policy.bundleNotSafe);
    expect(screen.getByText(cx.gap.NO_BOUNDING_QUOTA_fix)).toBeTruthy();
  });
});

describe('check status and figure labels', () => {
  it('reads a pending verification as not checked, never as passed or failed', () => {
    view(<CheckStatus check={{ ok: false, status: 'VERIFICATION_PENDING', detail: null, failureClass: null, checkedAt: '2026-12-24T00:00:00.000Z' }} />);
    expect(screen.getByText(cx.check.VERIFICATION_PENDING)).toBeTruthy();
    expect(screen.queryByText(cx.check.VERIFIED)).toBeNull();
  });

  it('labels a figure live, estimated or manual', () => {
    expect(freshnessOf({ usageSource: 'SUPPLIER_REPORTED', confidence: 'CONFIRMED', stale: false })).toBe('live');
    expect(freshnessOf({ usageSource: 'SUPPLIER_REPORTED', confidence: 'HIGH', stale: true })).toBe('estimated');
    expect(freshnessOf({ usageSource: 'MEASURED', confidence: 'HIGH', stale: false })).toBe('estimated');
    expect(freshnessOf({ usageSource: 'MANUALLY_CONFIRMED', confidence: 'HIGH', stale: false })).toBe('manual');
  });

  it('has a text in both languages for every code of the contract', () => {
    for (const messages of [cx, cxFa]) {
      const has = (group: Record<string, unknown>, codes: readonly string[]) => codes.forEach((code) => expect(group[code], code).toBeTruthy());
      has(messages.check, CONNECTION_CHECK_STATUSES);
      has(messages.gap, OVERAGE_CONTROL_GAPS);
      has(messages.gap, OVERAGE_CONTROL_GAPS.map((g) => `${g}_fix`));
      has(messages.missing, PROFILE_MISSING_FACTS);
      has(messages.reason, SUPPLY_INELIGIBILITY_REASONS);
      has(messages.remedy, SUPPLY_REMEDIATIONS);
    }
  });
});

const account = {
  id: 'acc', accessMethod: 'PROGRAMMATIC_CREDENTIAL', currentTerm: null, lastSyncAt: null, lastCheck: null, lastError: null, allowedActions: [],
  routingEnabled: false, balance: { source: 'supplier', reportedAt: '2026-12-24T00:00:00.000Z', available: true, balances: [{ currency: 'CNY', total: '110.00', granted: null, toppedUp: null }] },
} as unknown as SupplyAccountDto;

describe('account service panel', () => {
  it('gives each reason its remedy and a link, and shows a balance without a quota bar', async () => {
    const service = supplyAccountServiceSchema.parse({
      accountId: 'acc', asOf: '2026-12-24T00:00:00.000Z', eligible: false, warnings: [], inFlight: 2, draining: true,
      reasons: [{ code: 'CONNECTION_DISABLED', remediation: 'ENABLE_CONNECTION', target: { type: 'CONNECTION', id: 'c1' } }],
    });
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).endsWith('/service') ? new Response(JSON.stringify({ data: service })) : new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 }),
    );
    view(<ServicePanel account={account} />);
    const link = await screen.findByRole('link', { name: cx.service.target.CONNECTION });
    expect(link.getAttribute('href')).toBe('/en/admin/supply/connections/c1');
    expect(screen.getByText(cx.remedy.ENABLE_CONNECTION)).toBeTruthy();
    expect(screen.getByText(cx.service.draining)).toBeTruthy();
    expect(screen.getByTestId('balance').textContent).toBe('110.00 CNY');
    expect(screen.queryByRole('progressbar')).toBeNull();
    // Quota, reservations, overage control and exposure answer 404: each says so and shows no figure.
    await vi.waitFor(() => expect(screen.getAllByTestId("unavailable")).toHaveLength(4));
  });
});

describe('supplier usage and balance notifications', () => {
  it('has both texts in both languages, and calls the balance money rather than a quota', () => {
    for (const messages of [notifications, notificationsFa]) {
      const kinds = messages.kinds.supply as Record<string, string>;
      expect(kinds.usage_difference).toContain('{adopted, select,');
      expect(kinds.usage_difference).toContain('{accountName}');
      expect(kinds.balance_low).toContain('{currency}');
    }
    expect(notifications.kinds.supply.balance_low).toContain('not a quota');
  });
});

describe('operator attestation', () => {
  const attestation = { at: '2026-12-24T00:00:00.000Z', byUserId: 'u1', evidence: 'LIVE_SMOKE_RUN' as const, reference: 'run-1' };
  const check = (status: 'VERIFICATION_PENDING' | 'INVALID_SECRET') => ({ status, checkedAt: '2026-12-24T00:00:00.000Z' }) as never;

  it('says MuxAI did not check it, in a warning tone, and keeps a later failure visible', () => {
    view(<CheckStatus check={check('VERIFICATION_PENDING')} attestation={attestation} />);
    const text = screen.getByTestId('check-status').textContent ?? '';
    expect(text).toMatch(/^Not checked by MuxAI; attested by an operator on /);
    expect(text).not.toMatch(/verified/i);
    cleanup();
    view(<CheckStatus check={check('INVALID_SECRET')} attestation={attestation} />);
    expect(screen.getByTestId('check-status').textContent).toContain('The key was refused');
    expect(screen.getByTestId('check-status').textContent).toContain('attested by an operator');
    expect(cxFa.check.attested).toContain('{date}');
  });
});

describe('remaining cost exposure', () => {
  it('shows the figures of the route and the balance as the string the seller sent', async () => {
    const exposure = supplyCostExposureSchema.parse({
      accountId: 'acc', accountName: 'Plan', asOf: '2026-12-24T00:00:00.000Z', bundle: true, prepaid: null,
      overflow: { status: 'AUTHORIZED', cap: '20.000000000', spent: '1.000000000', held: '2.000000000', open: '0.000000000', unused: '17.000000000', periodStart: null, periodEnd: null, booked: '1.000000000', openRequests: 0, openExposure: '0.000000000' },
      balance: { source: 'supplier', reportedAt: '2026-12-24T00:00:00.000Z', available: true, balances: [{ currency: 'CNY', total: '7.50', granted: null, toppedUp: null }] },
    });
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).endsWith('/exposure') ? new Response(JSON.stringify({ data: exposure })) : new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 }),
    );
    view(<ServicePanel account={account} />);
    expect(await screen.findByText(cx.exposure.unused)).toBeTruthy();
    expect(screen.getByText(cx.exposure.noTerm)).toBeTruthy();
    expect(screen.getByTestId('balance').textContent).toBe('7.50 CNY');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

describe('account reconciliation', () => {
  const base = {
    accountId: 'acc', accountName: 'Plan', from: '2026-12-01T00:00:00.000Z', to: '2026-12-24T00:00:00.000Z', checkedAt: '2026-12-24T00:00:00.000Z', state: 'INCOMPLETE',
    revenue: { journal: '2.000000000', charges: '2.000000000', difference: '0.000000000', paid: '2.000000000', requests: 2, differing: [], differingCount: 0 },
    cost: { recognizedFixed: '1.000000000', invoicedUsage: '0.000000000', bookedUsage: '0.000000000', pendingRequests: 1, overflow: { booked: '0.000000000', engine: '0.000000000', difference: '0.000000000', differing: [], differingCount: 0, openRequests: 0, openExposure: '0.000000000' } },
    usage: [], balance: [], missing: ['COST_PENDING'],
  };

  it('never calls an incomplete period agreed, and says why', () => {
    view(<ThreeWayResult data={supplyThreeWaySchema.parse(base)} />);
    expect(screen.getByTestId('three-way-state').textContent).toContain(cx.threeWay.state.INCOMPLETE);
    expect(screen.queryByText(cx.threeWay.state.AGREED)).toBeNull();
    expect(screen.getByText(cx.threeWay.missing.COST_PENDING)).toBeTruthy();
  });

  it('lists differences one by one even when they cancel out', () => {
    const differing = [
      { requestId: 'req-a', journal: '1.000000000', charged: '2.000000000' },
      { requestId: 'req-b', journal: '2.000000000', charged: '1.000000000' },
    ];
    view(<ThreeWayResult data={supplyThreeWaySchema.parse({ ...base, state: 'DIFFERENCES', missing: [], revenue: { ...base.revenue, differing, differingCount: 2 } })} />);
    expect(screen.getByTestId('revenue-differences').querySelectorAll('li')).toHaveLength(2);
    expect(screen.getByTestId('three-way-state').textContent).toContain(cx.threeWay.state.DIFFERENCES);
  });

  it('words the unknown split and the cost action in both languages', () => {
    for (const messages of [admin, adminFa]) {
      expect(messages.reconciliation.reasonCodes.OVERAGE_SPLIT_UNKNOWN).toBeTruthy();
      expect(messages.reconciliation.stateCostBody).toBeTruthy();
    }
    expect(Object.keys(cxFa.threeWay.missing)).toEqual(Object.keys(cx.threeWay.missing));
  });
});

describe('supply refusals from Providers', () => {
  it('links a supply connection to its page, and names no account for a known key', () => {
    view(<FailureText text={errors.MANAGED_UNDER_SUPPLY} />);
    expect(screen.getByRole('link', { name: 'Admin > Supply' }).getAttribute('href')).toBe('/en/admin/supply/connections');
    expect(errors.CREDENTIAL_BELONGS_TO_SUPPLY).not.toContain('{');
    expect(errors.INTERACTIVE_PLAN_KEY).toContain('Nothing was sent');
  });
});

describe('screens on a narrow phone and lifecycle refusals', () => {
  const long = { ...account, displayName: 'DeepSeek bundle for the Tehran research team 2026' } as SupplyAccountDto;

  it('lets the label of a button with an account name wrap, with the whole name reachable', () => {
    view(<QuotaOfAccount account={long} />);
    const button = screen.getByRole('button', { name: new RegExp(long.displayName) });
    expect(button.className).toContain('whitespace-normal');
    expect(button.className.split(' ')).not.toContain('whitespace-nowrap');
    expect(button.getAttribute('title')).toContain(long.displayName);
  });

  it('offers no attestation for a lifecycle refusal, and says why when there is a reason worth telling', () => {
    const refused = (code: string) => ({ ...account, allowedActions: [{ action: 'attest', allowed: false, disabledReason: { code } }] }) as SupplyAccountDto;
    view(<AccountActions account={refused('STATE_TRANSITION')} />);
    expect(screen.queryByRole('button', { name: cx.attest.action })).toBeNull();
    cleanup();
    view(<AccountActions account={refused('ATTESTATION_NOT_NEEDED')} />);
    expect(screen.getByRole('button', { name: cx.attest.action }).hasAttribute('disabled')).toBe(true);
  });

  it('keeps a stop setting that exists apart from one that is confirmed, in both languages', () => {
    for (const messages of [cx, cxFa]) {
      expect(messages.gap.hardStopNotConfirmed).not.toBe(messages.gap.hardStopNotOffered);
      expect(messages.policy.hardStop).toBeTruthy();
    }
    expect(cx.policy.hardStop).toContain('offers a stop setting');
  });
});

describe('the sellers account ID where keys share one allowance', () => {
  it('words the refusal and links to the account', () => {
    view(<AccountActions account={{ ...account, allowedActions: [{ action: 'enable_routing', allowed: false, disabledReason: { code: 'REFERENCE_MISSING' } }] } as SupplyAccountDto} />);
    const note = screen.getByTestId('reference-missing');
    expect(note.textContent).toContain(supply.accounts.supplierReferenceShared);
    expect(screen.getByRole('link', { name: supply.accounts.referenceRemedy }).getAttribute('href')).toBe('/en/admin/supply/subscriptions?account=acc');
    expect(screen.getByText(supply.reasons.REFERENCE_MISSING)).toBeTruthy();
    for (const code of ['REFERENCE_MISSING', 'NO_SUPPLIER_PROFILE', 'OVERFLOW_CAP_OF_AGREEMENT'] as const) {
      expect(errors[code]).toBeTruthy();
      expect(supplyFa.reasons[code]).toBeTruthy();
    }
  });
});

describe('whose figure it is', () => {
  const at = '2026-12-24T00:00:00.000Z';
  const window_ = {
    definitionId: 'd', scope: 'ACCOUNT', scopeId: 'acc', unit: 'REQUESTS', windowKind: 'FIXED', windowSeconds: 3600, renews: false, calendarUnit: null,
    modelIds: null, label: null, allowance: '10', usableAllowance: '10', consumed: '1', reserved: '0', available: '9', windowStart: at, windowEnd: null,
    nextResetAt: null, lastSyncAt: at, lastSyncSource: 'MANUALLY_CONFIRMED', overflowMetered: false, usageSource: 'MEASURED', confidence: 'HIGH', stale: false, exhaustedUntil: null,
  };
  const serve = (windows: unknown[], remainingSource: 'METERING' | 'CAPACITY_ENGINE' | null) => {
    const quota = accountQuotaSchema.parse({ accountId: 'acc', admits: true, refusal: null, inFlight: 0, maxConcurrency: null, windows, tightest: null, confidence: 'HIGH', openHoldIds: [] });
    const money = '1.000000000';
    const exposure = supplyCostExposureSchema.parse({
      accountId: 'acc', accountName: 'Plan', asOf: at, bundle: true, balance: null,
      prepaid: { termId: 't', termEndsAt: at, unit: 'REQUESTS', allowance: '10', remaining: '5', remainingSource, planningValue: money, unrecognizedCost: money },
      overflow: { status: 'NOT_AUTHORIZED', cap: money, spent: money, held: money, open: money, unused: money, periodStart: null, periodEnd: null, booked: money, openRequests: 0, openExposure: money },
    });
    vi.stubGlobal('fetch', async (url: string) => {
      const data = String(url).endsWith('/quota') ? quota : String(url).endsWith('/exposure') ? exposure : null;
      return data ? new Response(JSON.stringify({ data })) : new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 });
    });
    view(<ServicePanel account={account} />);
  };

  it('says who gave the last synchronized figure, or that there was never one', async () => {
    serve([window_, { ...window_, definitionId: 'e', lastSyncAt: null, lastSyncSource: null }], null);
    const [synced, never] = await screen.findAllByTestId('last-sync');
    expect(synced!.textContent).toContain(cx.service.syncSource.MANUALLY_CONFIRMED);
    expect(never!.textContent).toBe(cx.service.neverSynced);
    // The label of the consumed figure stays what usageSource says.
    expect(screen.getAllByText(cx.service.estimated).length).toBeGreaterThan(0);
    expect((await screen.findByTestId('remaining')).textContent).toBe('5 requests');
  });

  it('says which count the remaining prepaid amount is', async () => {
    serve([], 'CAPACITY_ENGINE');
    expect((await screen.findByTestId('remaining')).textContent).toContain(cx.exposure.remainingSource.CAPACITY_ENGINE);
  });
});
