// @vitest-environment jsdom
// Every Phase 3 supply screen and dialog, in both languages, with an intl setup that fails on a
// message that is missing or lacks a value: a key read from a variable is not seen by static checks.
import {
  accountDrainSchema,
  ACCOUNT_STOP_CAUSES,
  accountQuotaSchema,
  balanceThresholdSchema,
  distributionPreviewSchema,
  overflowCapSchema,
  poolSharesSchema,
  sellerStopConfirmationSchema,
  adminModelDtoSchema,
  providerDtoSchema,
  supplierAgreementSchema,
  supplierProfileSchema,
  supplyAccountSchema,
  supplyAccountServiceSchema,
  capacityReservationSchema,
  supplyConnectionSchema,
  supplyCostExposureSchema,
  supplyOverageSchema,
  supplyPoolSchema,
  supplyThreeWaySchema,
  type SupplierAgreementDto,
  type SupplyAccountDto,
} from '@muxai/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FailureText, isLinkedRefusal } from '../src/components/failure-text.tsx';
import { RefusalAccountLink } from '../src/components/refusal-account.tsx';
import { useErrorMessage } from '../src/lib/errors.ts';
import { RowResults } from '../src/features/admin/supply/row-results.tsx';
import { aboveBound, useCostBoundHint } from '../src/features/admin/cost-bound.tsx';
import { SupplierBalance } from '../src/features/admin/supplier-balance.tsx';
import { PolicyDialog } from '../src/features/admin/supply/routing-screen.tsx';
import { AccountDialog } from '../src/features/admin/supply/account-forms.tsx';
import { Reconciliation } from '../src/features/admin/reports-screen.tsx';
import { ModelsAndRoutes } from '../src/features/admin/models-routes.tsx';
import { ProviderScreen, ProvidersScreen } from '../src/features/admin/providers-screen.tsx';
import { EditAgreement } from '../src/features/admin/supply/agreement-screen.tsx';
import { AccountActions } from '../src/features/admin/supply/account-actions.tsx';
import { ConnectionScreen, PolicyReview } from '../src/features/admin/supply/connection-screen.tsx';
import { ConfirmStop } from '../src/features/admin/supply/overage.tsx';
import { ConnectionWizard, ConnectionWizardScreen } from '../src/features/admin/supply/connection-wizard.tsx';
import { ConnectionsScreen } from '../src/features/admin/supply/connections-screen.tsx';
import { DistributionPreview, DrainText, PoolShares, PreviewResult, SharesTable, WeightText } from '../src/features/admin/supply/distribution.tsx';
import { OverageControl } from '../src/features/admin/supply/overage.tsx';
import { ServicePanel } from '../src/features/admin/supply/service-panel.tsx';
import { ThreeWay, ThreeWayResult } from '../src/features/admin/supply/three-way.tsx';
import { ApiError, setCsrfToken } from '../src/lib/api/client.ts';
import { ConsoleQueryClient } from '../src/lib/query-client.ts';

vi.mock('next/navigation', async (original) => ({ ...(await original<object>()), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/en', useSearchParams: () => new URLSearchParams() }));

type Locale = 'en' | 'fa';
const load = (locale: Locale) => {
  const dir = join(__dirname, '../messages', locale);
  return Object.fromEntries(readdirSync(dir).map((file) => [file.replace('.json', ''), JSON.parse(readFileSync(join(dir, file), 'utf8'))]));
};
const messages = { en: load('en'), fa: load('fa') };

const problems: string[] = [];
const unrouted: string[] = [];

const at = '2026-12-24T00:00:00.000Z';
const later = '2030-01-01T00:00:00.000Z';
const money = '2.000000000';
const actions = (...names: string[]) => names.map((action) => ({ action, allowed: true }));
const refused = (action: string, code: string) => ({ action, allowed: false, disabledReason: { code } });

const profile = supplierProfileSchema.parse({
  id: 'p', version: 1, family: 'glm', channel: 'NEGOTIATED_CAPACITY', seller: 'Seller', product: 'Bundle', label: { en: 'Bundle', fa: 'بسته' },
  commercialUse: 'REQUIRES_AGREEMENT', notConnectable: null,
  modes: [{ mode: 'METERED', section: 'PROVIDERS', providerKind: 'zai' }, { mode: 'BUNDLE', section: 'SUPPLY', providerKind: null }],
  overage: 'UNKNOWN', supplierHardStopAvailable: false, credentialKinds: ['API_KEY'], regions: [], addressSource: 'AGREEMENT', models: [],
  usageReporting: { inResponse: true, inStream: true }, chargeUnits: ['REQUESTS'], reset: null, keysShareAccountQuota: true,
  missing: ['NO_PUBLIC_ADDRESS'], requires: ['A signed contract'], sources: [{ url: 'https://example.test/terms', checkedOn: '2026-12-01', covers: 'Terms' }], notes: ['A note'],
});

const connection = supplyConnectionSchema.parse({
  id: 'c1', name: 'C', agreementId: 'ag', agreementName: 'A', supplierId: 's', supplierName: 'S',
  profile: { id: 'p', version: 1, latestVersion: 1, label: { en: 'P', fa: 'پ' }, family: 'glm', channel: 'NEGOTIATED_CAPACITY' },
  commercialMode: 'HYBRID', accessMethod: 'PROGRAMMATIC_CREDENTIAL', supplyType: 'SUBSCRIPTION_CAPACITY', region: null, address: 'https://api.example.test',
  addressApproved: false, enabled: false, askSellerFor: [], models: [], accountCount: 1, createdAt: at, updatedAt: at,
  allowedActions: actions('enable', 'edit'),
  policy: {
    agreementStatus: 'APPROVED', agreementInForce: true, validFrom: at, validTo: later, apiDistributionAllowed: true, studioUseAllowed: false,
    capacitySharing: 'NONE', customerScope: 'ANY', permittedSegments: [], permittedWorkspaceIds: [], dataRequirements: [],
    permittedRoutingStrategies: [], exclusiveUse: true, overage: 'UNKNOWN', supplierHardStopAvailable: false,
    overflow: { behaviour: 'BLOCKED', cap: null }, usageEvidence: 'RESPONSES', chargeUnits: ['REQUESTS'], keysShareAccountQuota: true,
    overageControl: [{ accountId: 'acc', accountName: 'Plan', gaps: ['NO_SUPPLIER_HARD_STOP', 'NO_BOUNDING_QUOTA'], blocking: ['NO_BOUNDING_QUOTA'] }],
  },
});

const account: SupplyAccountDto = supplyAccountSchema.parse({
  id: 'acc', displayName: 'Plan', supplierId: 's', supplierName: 'S', agreementId: 'ag', agreementName: 'A', agreementStatus: 'APPROVED',
  planId: null, planName: null, providerId: 'c1', providerOrigin: 'https://api.example.test', supplyType: 'SUBSCRIPTION_CAPACITY', credentialId: 'k',
  supplierAccountReference: null, maskedEmail: null, state: 'PENDING_VERIFICATION', stateChangedAt: at, routingEnabled: false,
  dedicatedWorkspaceId: null, quotaGroupId: 'g', maxConcurrency: null, supportedModelIds: null, modalities: ['text'], autoRenewal: false,
  renewalDate: null, warningDays: null, poolIds: [], currentTerm: { id: 't', startsAt: at, endsAt: later, currentLandedCost: money },
  activatedAt: null, lastVerifiedAt: null, lastVerificationOk: null, lastQuotaSyncAt: null, accessMethod: 'PROGRAMMATIC_CREDENTIAL',
  commercialMode: 'HYBRID', lastCheck: { ok: false, status: 'VERIFICATION_PENDING', detail: null, failureClass: null, checkedAt: at },
  attestation: null, lastSyncAt: at, lastError: { source: 'CHECK', code: 'AUTH', detail: 'refused', at },
  balance: { source: 'supplier', reportedAt: at, available: false, balances: [{ currency: 'CNY', total: '1.00', granted: '1.00', toppedUp: '0' }] },
  notes: null, archivedAt: null, createdAt: at, updatedAt: at,
  allowedActions: [
    ...actions('edit', 'set_credential', 'add_term', 'verify', 'refresh_quota', 'renew', 'archive', 'attest', 'transition:READY'),
    refused('enable_routing', 'REFERENCE_MISSING'),
    refused('transition:ACTIVE', 'CREDENTIAL_MISSING'),
  ],
});

const service = supplyAccountServiceSchema.parse({
  accountId: 'acc', asOf: at, eligible: false, warnings: ['NO_SUPPLIER_HARD_STOP'], inFlight: null, draining: true,
  reasons: [
    { code: 'OVERAGE_CONTROL', remediation: 'ENABLE_CONNECTION', target: { type: 'CONNECTION', id: 'c1' }, params: { gaps: 'NO_BOUNDING_QUOTA,UNKNOWN' } },
    { code: 'QUOTA_USED_UP', remediation: 'RECORD_TERM', target: { type: 'ACCOUNT', id: 'acc' }, params: { resetsAt: later } },
  ],
});

const window_ = {
  definitionId: 'd', scope: 'ACCOUNT', scopeId: 'acc', unit: 'REQUESTS', windowKind: 'FIXED', windowSeconds: 3600, renews: false, calendarUnit: null,
  modelIds: null, label: null, allowance: '10', usableAllowance: '10', consumed: '1', reserved: '0', available: '9', windowStart: at, windowEnd: later,
  nextResetAt: null, lastSyncAt: at, lastSyncSource: 'SUPPLIER_REPORTED', overflowMetered: false, usageSource: 'MEASURED', confidence: 'HIGH', stale: false, exhaustedUntil: null,
};
const quota = accountQuotaSchema.parse({ accountId: 'acc', admits: true, refusal: null, inFlight: 0, maxConcurrency: null, windows: [window_, { ...window_, definitionId: 'r', renews: true, nextResetAt: later }, { ...window_, definitionId: 'n', renews: true, nextResetAt: null }], tightest: null, confidence: 'HIGH', openHoldIds: [] });

const confirmation = sellerStopConfirmationSchema.parse({
  id: 'k1', accountId: 'acc', kind: 'SELLER_BALANCE', status: 'IN_FORCE', balances: [{ currency: 'CNY', total: '0' }], exposure: money,
  noAutoRecharge: true, noCreditLine: true, asOf: at, validUntil: later, reason: 'seen', byUserId: 'u', createdBy: { userId: 'u', name: 'Sara Ahmadi' }, createdAt: at,
});
const cap = overflowCapSchema.parse({
  id: 'cap', scope: 'ACCOUNT', scopeId: 'acc', cap: money, held: '0.000000000', spent: '0.000000000', open: '0.000000000', room: money,
  validFrom: at, validTo: later, reason: 'r', createdByUserId: 'u', createdBy: { userId: 'u', name: 'Sara Ahmadi' }, createdAt: at, updatedAt: at, archivedAt: null,
  allowedActions: actions('update', 'lower', 'archive'),
});
const overage = supplyOverageSchema.parse({
  accountId: 'acc', underGate: true, gaps: ['NO_SUPPLIER_HARD_STOP', 'NO_BOUNDING_QUOTA'], confirmations: [confirmation], caps: [cap], agreementCap: '50.000000000',
  balanceThresholds: [balanceThresholdSchema.parse({ currency: 'CNY', threshold: '5', alertedAt: at, updatedAt: at })],
  allowedActions: [
    ...actions('confirm_hard_stop', 'confirm_balance', 'withdraw_balance', 'set_cap'),
    refused('withdraw_hard_stop', 'NOTHING_TO_WITHDRAW'),
  ],
});

const exposure = supplyCostExposureSchema.parse({
  accountId: 'acc', accountName: 'Plan', asOf: at, bundle: true,
  prepaid: { termId: 't', termEndsAt: later, unit: 'REQUESTS', allowance: '10', remaining: '5', remainingSource: 'METERING', planningValue: money, unrecognizedCost: money },
  overflow: { status: 'AUTHORIZED', cap: money, spent: money, held: money, open: money, unused: money, periodStart: null, periodEnd: null, booked: money, openRequests: 1, openExposure: money },
  balance: null,
});

const threeWay = supplyThreeWaySchema.parse({
  accountId: 'acc', accountName: 'Plan', from: at, to: later, checkedAt: at, state: 'DIFFERENCES',
  revenue: { journal: money, charges: money, difference: money, paid: money, requests: 2, differing: [{ requestId: 'r', journal: money, charged: money }], differingCount: 3 },
  cost: { recognizedFixed: money, invoicedUsage: money, bookedUsage: money, pendingRequests: 1, overflow: { booked: money, engine: money, difference: money, differing: [{ requestId: 'r', booked: money, engine: money }], differingCount: 1, openRequests: 1, openExposure: money } },
  usage: [], balance: [], missing: ['COST_PENDING'],
});

const row = { routeId: 'r', providerId: 'p', providerName: 'Seller', accountId: 'acc', accountName: 'Plan', poolId: 'pool', supplyType: 'SUBSCRIPTION_CAPACITY', synthetic: true, weight: 1, standby: false, requests: 100, beyondBundle: 7, shareBps: 10000, excluded: null, ranOut: null };
const preview = distributionPreviewSchema.parse({
  modelId: 'm', requests: 100, unplaced: 3, modelPolicy: { policyId: null, version: null, strategy: 'WEIGHTED' }, poolPolicies: [], marginGuard: 'unknown',
  basis: 'SEQUENTIAL_FROM_CURRENT_STATE', measuredAt: at,
  rows: [
    row,
    { ...row, accountId: 'b', weight: 0, standby: true, poolId: 'other', ranOut: { afterRequests: 3, reason: 'account_reserve' } },
    { ...row, accountId: 'd', excluded: { reason: 'margin', clause: null, margin: { basis: 'METERED_OVERFLOW', unit: 'output', planningRate: money, meteredRate: money, limit: money } } },
  ],
});
const shares = poolSharesSchema.parse({
  poolId: 'pool', from: at, to: later, policy: { policyId: null, version: null, strategy: 'WEIGHTED' }, changedAt: at, observedRequests: 4,
  rows: [{ accountId: 'acc', accountName: 'Plan', member: false, receiving: false, weight: 0, configuredShareBps: null, observedShareBps: 100, observedRequests: 4, deviationBps: 5, viaFailover: 1 }],
});
const drains = [
  accountDrainSchema.parse({ accountId: 'a', accountName: 'A', selectable: false, stoppedBy: ['ROUTING_DISABLED'], inFlight: 2, drained: false, measuredAt: at }),
  accountDrainSchema.parse({ accountId: 'b', accountName: 'B', selectable: false, stoppedBy: ['ROUTING_DISABLED'], inFlight: 0, drained: true, measuredAt: at }),
  accountDrainSchema.parse({ accountId: 'c', accountName: 'C', selectable: true, stoppedBy: [], inFlight: 0, drained: false, measuredAt: at }),
];
const pool = supplyPoolSchema.parse({ id: 'pool', name: 'Pool', description: null, status: 'ACTIVE', dedicatedWorkspaceId: null, sharedOverflowAllowed: false, authorizedWorkspaceIds: null, modelIds: null, eligibleSupplierIds: [], priority: 1, maxConcurrency: null, allowDegraded: false, memberCount: 1, createdAt: at, updatedAt: at, allowedActions: [] });
const me = { user: { id: 'u', email: 'o@example.test', name: 'Op', locale: 'en', isPlatformOperator: true }, memberships: [], activeWorkspaceId: null, csrfToken: 't', mode: 'demo' };

type Answer = 'ok' | 'pending' | 404 | 500;
const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
// The other value of each, and neither.
const otherQuota = accountQuotaSchema.parse({ ...quota, windows: [{ ...window_, lastSyncSource: 'MANUALLY_CONFIRMED' }, { ...window_, definitionId: 'e', lastSyncAt: null, lastSyncSource: null }] });
const otherExposures = (['CAPACITY_ENGINE', null] as const).map((remainingSource) => supplyCostExposureSchema.parse({ ...exposure, prepaid: { ...exposure.prepaid, remainingSource } }));

const reservation = capacityReservationSchema.parse({
  id: 'res', requestId: 'q', attempt: 1, accountId: 'acc', agreementId: 'ag', poolId: null, modelId: 'm', workspaceId: 'w', state: 'HELD', stateReason: null,
  estimate: { requests: 1, inputTokens: 1, maxOutputTokens: 1 }, usageSource: null, confidence: null, createdAt: at, dispatchedAt: null, expiresAt: later, closedAt: null, allowedActions: [],
});

/** Answers by path; `exposureAnswer` sets the state of the exposure read alone. */
function serve(exposureAnswer: Answer = 'ok', all: Answer = 'ok', other: { quota?: unknown; exposure?: unknown } = {}) {
  const routes: [RegExp, unknown][] = [
    [/\/api\/me$/, me],
    [/\/profiles$/, [profile]],
    [/\/connections\/c1$/, connection],
    [/\/connections$/, [connection]],
    [/\/accounts\/acc\/service$/, service],
    [/\/accounts\/acc\/quota$/, other.quota ?? quota],
    [/\/accounts\/acc\/overage$/, overage],
    [/\/overage\/confirmations$/, [confirmation]],
    [/\/accounts\/acc\/exposure$/, other.exposure ?? exposure],
    [/\/accounts\/acc\/reconciliation$/, threeWay],
    [/\/capacity\/reservations$/, [reservation]],
    [/\/accounts$/, [account]],
    [/\/accounts\/acc$/, account],
    [/\/routing\/pools\/pool\/shares$/, shares],
    [/\/pools\/pool\/members$/, []],
    [/\/supplier-balance$/, { reason: null, report: account.balance }],
    [/\/(agreements|plans|quota-definitions|workspaces|providers|models|quota-groups|cost-rates)$/, []],
  ];
  setCsrfToken('t');
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(String(input), 'http://x').pathname;
    const state: Answer = /\/exposure$/.test(path) ? exposureAnswer : /\/api\/me$/.test(path) ? 'ok' : all;
    if (state === 'pending') return new Promise<Response>(() => {});
    if (state !== 'ok') return respond(state, { error: { code: state === 404 ? 'NOT_FOUND' : 'INTERNAL', message: 'x' } });
    const found = routes.find(([pattern]) => pattern.test(path));
    if (!found) {
      unrouted.push(path);
      return respond(404, { error: { code: 'NOT_FOUND', message: 'x' } });
    }
    return respond(200, { data: found[1], nextCursor: null });
  });
}

const view = (locale: Locale, node: ReactNode) =>
  render(
    <QueryClientProvider client={new ConsoleQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NextIntlClientProvider
        locale={locale}
        messages={messages[locale]}
        timeZone="UTC"
        onError={(error) => {
          problems.push(`${locale}: ${error.message}`);
          throw error;
        }}
      >
        {node}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

/** Opens every enabled button that opens a dialog, choosing each option of its selects, then closes it. */
async function openDialogs(locale: Locale): Promise<number> {
  let opened = 0;
  const count = screen.queryAllByRole('button').length;
  for (let i = 0; i < count; i += 1) {
    const button = screen.queryAllByRole('button')[i] as HTMLButtonElement | undefined;
    if (!button || button.disabled) continue;
    fireEvent.click(button);
    await settle();
    const dialog = screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');
    if (!dialog) continue;
    opened += 1;
    for (const select of dialog.querySelectorAll('select')) {
      for (const option of [...select.options]) fireEvent.change(select, { target: { value: option.value } });
    }
    const leave = [messages[locale].common.cancel, messages[locale].common.close];
    const buttons = within(dialog).getAllByRole('button');
    fireEvent.click(buttons.find((b) => leave.includes(b.textContent ?? '') || leave.includes(b.getAttribute('aria-label') ?? ''))!);
    await settle();
  }
  return opened;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  expect(problems.splice(0)).toEqual([]);
  expect(unrouted.splice(0)).toEqual([]);
});

function CostHints() {
  const hint = useCostBoundHint();
  return (
    <>
      <p>{hint({ supplierCostBound: money, overflowExposure: money })}</p>
      <p>{hint({ supplierCostBound: money, overflowExposure: null })}</p>
      <p>{hint({ supplierCostBound: null, overflowExposure: money })}</p>
    </>
  );
}

const notRecorded = new ApiError(409, 'SUPPLY_ACTION_REFUSED', 'x', { action: 'verify', reason: { code: 'CONNECTION_NOT_RECORDED' } });
const taken = new ApiError(409, 'REFERENCE_TAKEN', 'x', { field: 'supplierAccountReference', accountId: 'acc' });

const ofProvider = new ApiError(409, 'SUPPLY_ACTION_REFUSED', 'x', { action: 'set_credential', reason: { code: 'CREDENTIAL_OF_PROVIDER' } });
const agreement = {
  id: 'ag', name: 'A', approvedOrigins: ['https://api.example.test'], exclusiveUse: true, overflowCap: null, validFrom: null, validTo: null,
  apiDistributionAllowed: true, studioUseAllowed: false, capacitySharing: 'NONE', customerScope: 'ANY', permittedSegments: [], permittedWorkspaceIds: [],
  dataRequirements: [], authorizedUseCases: [], permittedRoutingStrategies: [], productReference: null, geographicAvailability: null, documentRef: null, notes: null,
} as unknown as SupplierAgreementDto;

const unreadable = new ApiError(503, 'PROVIDER_CREDENTIALS_UNREADABLE', 'x');

/** The refusals as a dialog words them. */
function Refusals() {
  const message = useErrorMessage();
  return (
    <>
      <p data-testid="not-recorded">
        <FailureText text={message(notRecorded)} />
      </p>
      <p data-testid="taken">{message(taken)}</p>
      <RefusalAccountLink error={taken} />
      <p data-testid="unreadable">
        <FailureText text={message(unreadable)} />
      </p>
      <p data-testid="of-provider">
        <FailureText text={message(ofProvider)} />
      </p>
    </>
  );
}

describe.each(['en', 'fa'] as const)('every Phase 3 supply screen (%s)', (locale) => {
  const dialogs = () => openDialogs(locale);

  it('connections list, wizard and connection page, with their dialogs', async () => {
    serve();
    view(locale, <ConnectionsScreen />);
    await screen.findAllByText('C');
    cleanup();

    view(locale, <ConnectionWizardScreen />);
    await settle();
    cleanup();
    view(locale, <ConnectionWizard profiles={[profile]} />);
    fireEvent.click(screen.getAllByRole('radio').find((r) => !(r as HTMLInputElement).disabled)!);
    for (const select of document.querySelectorAll('select')) {
      for (const option of [...select.options]) fireEvent.change(select, { target: { value: option.value } });
    }
    cleanup();

    view(locale, <ConnectionScreen id="c1" />);
    await screen.findByTestId('policy-review');
    await screen.findByTestId('reference-missing');
    for (const summary of document.querySelectorAll('summary')) fireEvent.click(summary);
    expect(await dialogs()).toBeGreaterThan(5);
    // That pass opened the quotas of the account in place; this one reaches their own dialog.
    expect(document.querySelector('button[aria-expanded="true"]')).toBeTruthy();
    expect(await dialogs()).toBeGreaterThan(5);
  }, 60_000);

  it('the Service tab, with the exposure loading, loaded and failed, and every dialog on it', async () => {
    serve('ok');
    view(locale, <ServicePanel account={account} />);
    await screen.findByTestId('overage-gaps');
    await screen.findByTestId('eligibility');
    await settle();
    for (const summary of document.querySelectorAll('summary')) fireEvent.click(summary);
    await settle();
    // Edit, credential, term, renewal, verify, refresh, attest, transition, archive, the two
    // confirmations, the withdrawal, the three cap actions, a new cap and the thresholds.
    expect(await dialogs()).toBeGreaterThanOrEqual(16);
    cleanup();
    for (const other of otherExposures) {
      serve('ok', 'ok', { quota: otherQuota, exposure: other });
      view(locale, <ServicePanel account={account} />);
      await screen.findByTestId('remaining');
      await screen.findAllByTestId('last-sync');
      cleanup();
    }
    // The exposure alone loading, absent and failed; then every read of the tab.
    for (const state of ['pending', 404, 500] as const) {
      serve(state);
      view(locale, <ServicePanel account={account} />);
      await screen.findByTestId('eligibility');
      await settle();
      cleanup();
    }
    for (const state of ['pending', 404, 500] as const) {
      serve(state, state);
      view(locale, <ServicePanel account={account} />);
      view(locale, <OverageControl account={account} />);
      await settle();
      cleanup();
    }
    // An attested account, whose tab also formats the day of the attestation.
    serve();
    view(locale, <ServicePanel account={{ ...account, attestation: { at, byUserId: 'u', evidence: 'LIVE_SMOKE_RUN', reference: 'x' } }} />);
    await screen.findAllByTestId('next-reset');
    cleanup();
    serve();
    view(locale, <AccountActions account={{ ...account, accessMethod: 'PORTAL_LOGIN_ONLY', attestation: { at, byUserId: 'u', evidence: 'LIVE_SMOKE_RUN', reference: 'x' } }} />);
    await dialogs();
  }, 90_000);

  it('the refusals of an unrecorded connection and of a seller account already registered', async () => {
    serve();
    view(
      locale,
      <>
        <Refusals />
        <AccountActions account={{ ...account, allowedActions: [refused('enable_routing', 'CONNECTION_NOT_RECORDED'), refused('verify', 'CONNECTION_NOT_RECORDED')] }} />
        <RowResults rows={[{ row: 0, ok: false, code: 'REFERENCE_TAKEN', accountId: 'acc' }, { row: 1, ok: false, code: 'CONNECTION_NOT_RECORDED' }]} />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId('refusal-account')[0]!.textContent).toContain('Plan'));
    const again = `/${locale}/admin/supply/connections/new`;
    expect(screen.getByTestId('not-recorded').querySelector('a')!.getAttribute('href')).toBe(again);
    expect(screen.getByTestId('connection-not-recorded').querySelector('a')!.getAttribute('href')).toBe(again);
    expect(screen.getByTestId('taken').textContent).toBe(messages[locale].errors.REFERENCE_TAKEN);
    for (const link of screen.getAllByTestId('refusal-account')) expect(link.getAttribute('href')).toContain('account=acc');
    expect(screen.getByTestId('row-results').textContent).toContain(messages[locale].supply.rowCodes.REFERENCE_TAKEN);
    expect(screen.getByTestId('row-results').textContent).toContain(messages[locale].supply.reasons.CONNECTION_NOT_RECORDED);
    expect(messages[locale].supply.reasons.CONNECTION_NOT_RECORDED).toBe(messages[locale].errors.CONNECTION_NOT_RECORDED);
    expect(isLinkedRefusal(notRecorded)).toBe(true);
    expect(screen.getByTestId('of-provider').querySelector('a')!.getAttribute('href')).toBe(`/${locale}/admin/providers`);
    expect(isLinkedRefusal(ofProvider)).toBe(true);
    expect(screen.getByTestId('unreadable').querySelector('a')!.getAttribute('href')).toBe(`/${locale}/admin/providers`);
    expect(isLinkedRefusal(unreadable)).toBe(true);
  });

  it('a refused approved address is said at its field, whether the form or the server refuses it', async () => {
    setCsrfToken('t');
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method !== 'PATCH') return respond(200, { data: [], nextCursor: null });
      sent.push(JSON.parse(String(init.body)));
      return respond(400, { error: { code: 'ADDRESS_NOT_ALLOWED', message: 'x', details: { field: 'approvedOrigins' } } });
    });
    view(locale, <EditAgreement agreement={agreement} />);
    fireEvent.click(screen.getByTestId('agreement-edit'));
    const field = screen.getByLabelText(messages[locale].supply.agreements.approvedOrigins);
    const refusedAtField = () => expect(field.getAttribute('aria-invalid')).toBe('true');
    const save = () => fireEvent.click(screen.getByTestId('agreement-edit-submit'));

    fireEvent.change(field, { target: { value: 'http://api.example.test' } });
    save();
    await settle();
    refusedAtField();
    expect(screen.getByRole('dialog').textContent).toContain(messages[locale].supply.agreements.approvedOriginsRefused);
    expect(sent).toHaveLength(0);

    fireEvent.change(field, { target: { value: 'https://10.0.0.1' } });
    save();
    await screen.findByText(messages[locale].errors.ADDRESS_NOT_ALLOWED);
    refusedAtField();
    expect(screen.getByRole('dialog').textContent).toContain(messages[locale].supply.agreements.approvedOriginsRefused);
    expect(sent).toEqual([{ approvedOrigins: ['https://10.0.0.1'] }]);
    // Both kinds of refused host are said, in the field and above, and no seller's host is named.
    const both = locale === 'en' ? [/private network/, /interactive/] : [/شبکهٔ خصوصی/, /استفادهٔ تعاملی/];
    for (const text of [messages[locale].supply.agreements.approvedOriginsRefused, messages[locale].errors.ADDRESS_NOT_ALLOWED]) {
      for (const cause of both) expect(text).toMatch(cause);
      expect(text).not.toMatch(/kimi|coding-intl|token-plan/i);
    }
  });

  it('a plan address refused by the Providers form is said at its address field', async () => {
    setCsrfToken('t');
    const kind = { kind: 'openai_compatible', label: 'Compatible', availability: 'available', verification: 'not_applicable', defaultBaseUrl: 'https://plan.example.test', sources: [], checkedOn: null, notes: [], credentialFields: [] };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const path = new URL(String(url), 'http://x').pathname;
      if (init?.method === 'POST') return respond(400, { error: { code: 'INTERACTIVE_PLAN_ADDRESS', message: 'x' } });
      return respond(200, { data: path.endsWith('/me') ? me : path.endsWith('/provider-kinds') ? [kind] : [], nextCursor: null });
    });
    view(locale, <ProvidersScreen />);
    await waitFor(() => expect((screen.getByTestId('add-provider') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('add-provider'));
    fireEvent.change(screen.getByLabelText(messages[locale].admin.providers.name), { target: { value: 'Plan' } });
    fireEvent.click(screen.getByTestId('add-provider-submit'));
    const sentence = await screen.findByText(messages[locale].errors.INTERACTIVE_PLAN_ADDRESS);
    const field = screen.getByLabelText(messages[locale].admin.providers.baseUrl);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toContain(sentence.id);
    expect(screen.getAllByText(messages[locale].errors.INTERACTIVE_PLAN_ADDRESS)).toHaveLength(1);
  });

  it('every cause that stops an account, and what a pool keeps free', async () => {
    serve();
    view(
      locale,
      <>
        <DrainText drain={accountDrainSchema.parse({ accountId: 'a', accountName: 'A', selectable: false, stoppedBy: [...ACCOUNT_STOP_CAUSES], inFlight: 0, drained: true, measuredAt: at })} />
        <PolicyDialog scope="POOL" scopeId="pool" />
      </>,
    );
    for (const cause of ACCOUNT_STOP_CAUSES) expect(screen.getByTestId('drain').textContent).toContain(messages[locale]['supply-connections'].distribution.stoppedBy[cause]);
    fireEvent.click(await screen.findByTestId('policy-create'));
    expect(screen.getByRole('dialog').textContent).toContain(messages[locale].supply.policies.capacityReserveHint);
  });

  it('the Service tab names a next reset with its time zone, beside a confirmation and its end', async () => {
    serve();
    view(locale, <ServicePanel account={account} />);
    const reset = (await screen.findAllByTestId('next-reset'))[1]!;
    const zone = new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-GB', { timeZoneName: 'short' }).formatToParts(new Date(later)).find((p) => p.type === 'timeZoneName')!.value;
    expect(reset.textContent).toContain(zone);
    const until = new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR-u-ca-persian' : 'en-US-u-ca-gregory', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(later));
    expect((await screen.findByTestId('confirmation')).textContent).toContain(until);
    // The person is named, on the confirmation and in its history.
    expect(screen.getByTestId('confirmation').textContent).toContain('Sara Ahmadi');
    fireEvent.click(screen.getByText(messages[locale]['supply-connections'].overage.history));
    await waitFor(() => expect(screen.getAllByText('Sara Ahmadi').length).toBeGreaterThan(1));
  });

  it('offers only the quota groups of the agreement the account is under', async () => {
    const group = (id: string, agreementId: string) => ({ id, agreementId, parentGroupId: null, name: `group-${id}`, maxConcurrency: null, notes: null, accountCount: 0, createdAt: at, updatedAt: at });
    const second = supplierAgreementSchema.parse({ ...agreement, id: 'ag2', supplierId: 's', supplierName: 'S', name: 'Second', status: 'APPROVED', version: 1, approval: null, accountCount: 0, createdAt: at, updatedAt: at, allowedActions: [] });
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const { pathname, search } = new URL(String(url), 'http://x');
      if (pathname.endsWith('/quota-groups')) {
        asked.push(search);
        return respond(200, { data: [group('mine', 'ag'), group('other', 'ag2')] });
      }
      return respond(200, { data: pathname.endsWith('/agreements') ? [second] : [], nextCursor: null });
    });
    const offered = async () => {
      fireEvent.click(screen.getByTestId('account-create'));
      return screen.findByLabelText(messages[locale].supply.accounts.quotaGroup);
    };
    view(locale, <AccountDialog connection={{ providerId: 'c1', agreementId: 'ag', supplyType: 'SUBSCRIPTION_CAPACITY' }} />);
    const select = await offered();
    await waitFor(() => expect(select.textContent).toContain('group-mine'));
    expect(select.textContent).not.toContain('group-other');
    expect(asked).toContain('?agreementId=ag');
    cleanup();

    // Without a connection the groups follow the agreement chosen in the form.
    view(locale, <AccountDialog />);
    const open = await offered();
    expect(open.textContent).not.toContain('group-');
    const chooser = screen.getByLabelText(messages[locale].supply.accounts.agreement);
    await waitFor(() => expect(chooser.textContent).toContain('Second'));
    fireEvent.change(chooser, { target: { value: 'ag2' } });
    await waitFor(() => expect(open.textContent).toContain('group-other'));
    expect(open.textContent).not.toContain('group-mine');
  });

  it('Providers neither lists nor edits a contracted supplier connection', async () => {
    const provider = (id: string, kind: string, name: string) =>
      providerDtoSchema.parse({
        id, kind, name, baseUrl: `https://${id}.example.test`, enabled: true, demo: false, status: 'not_configured', credentials: { configured: false, hints: {}, updatedAt: null },
        options: {}, renewalDate: null, health: { status: 'UNKNOWN', checkedAt: null, latencyMs: null, detail: null },
        balance: { estimated: null, confirmed: null, confirmedAt: null, lowBalanceThreshold: null, low: false, unmeteredAttempts: 0 },
        supplyType: 'DIRECT_METERED', supplierId: null, supplyAgreementId: null, routeCount: 0, createdAt: at, updatedAt: at,
      });
    const metered = provider('metered', 'openai', 'Metered seller');
    const contracted = provider('c1', 'contracted_supplier', 'Contracted seller');
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(String(url), 'http://x').pathname;
      asked.push(path);
      const data = path.endsWith('/me') ? me : path === '/api/admin/providers' ? [metered, contracted] : path === '/api/admin/providers/c1' ? contracted : [];
      return respond(200, { data, nextCursor: null });
    });
    view(locale, <ProvidersScreen />);
    await screen.findAllByText('Metered seller');
    expect(screen.queryByText('Contracted seller')).toBeNull();
    expect(document.querySelector('a[href$="/admin/providers/c1"]')).toBeNull();
    expect(screen.getByRole('link', { name: messages[locale].admin.providers.toSupply }).getAttribute('href')).toBe(`/${locale}/admin/supply/connections`);
    cleanup();

    view(locale, <ProviderScreen id="c1" />);
    await screen.findByTestId('managed-under-supply');
    expect(screen.getByRole('link', { name: messages[locale].admin.providers.openConnection }).getAttribute('href')).toBe(`/${locale}/admin/supply/connections/c1`);
    // No provider form, and nothing is read for one.
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(asked.filter((path) => path.startsWith('/api/admin/providers/c1/'))).toEqual([]);
    cleanup();

    // A route is never created on a contracted connection, so the form does not offer it.
    const model = adminModelDtoSchema.parse({ id: 'm', displayName: 'M', kind: 'CHAT', capabilities: { streaming: true, tools: false, structuredOutput: false, vision: false, embeddings: false, image: false, audio: false, video: false }, contextWindow: null, maxOutputTokens: null, media: null, enabled: true, demo: false, routes: [], updatedAt: at });
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(String(url), 'http://x').pathname;
      return respond(200, { data: path.endsWith('/providers') ? [metered, contracted] : path.endsWith('/models') ? [model] : [], nextCursor: null });
    });
    view(locale, <ModelsAndRoutes />);
    const add = (await screen.findByTestId('add-route')) as HTMLButtonElement;
    await waitFor(() => expect(add.disabled).toBe(false));
    fireEvent.click(add);
    const choices = screen.getByLabelText(messages[locale].admin.models.provider);
    expect([...(choices as HTMLSelectElement).options].map((option) => option.value)).toEqual(['metered']);
  });

  it('a missing overflow rate is worded with its remedy and offers no confirmation', async () => {
    const gaps = ['NO_OVERFLOW_RATE'];
    const texts = messages[locale]['supply-connections'];
    const said = () => {
      expect(document.body.textContent).toContain(texts.gap.NO_OVERFLOW_RATE);
      expect(document.body.textContent).toContain(texts.gap.NO_OVERFLOW_RATE_fix);
    };
    const flagged = supplyConnectionSchema.parse({ ...connection, policy: { ...connection.policy, overageControl: [{ accountId: 'acc', accountName: 'Plan', gaps, blocking: gaps }] } });
    view(locale, <PolicyReview connection={flagged} />);
    said();
    expect(screen.queryByRole('link', { name: texts.policy.recordConfirmation })).toBeNull();
    cleanup();

    serve();
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(String(url), 'http://x').pathname;
      if (path.endsWith('/overage')) return respond(200, { data: supplyOverageSchema.parse({ ...overage, gaps, confirmations: [], allowedActions: [] }) });
      if (path.endsWith('/service'))
        return respond(200, { data: supplyAccountServiceSchema.parse({ ...service, warnings: [], reasons: [{ code: 'OVERAGE_CONTROL', remediation: 'CLOSE_OVERAGE_GAPS', target: { type: 'ACCOUNT', id: 'acc' }, params: { gaps: gaps[0] } }] }) });
      return respond(404, { error: { code: 'NOT_FOUND', message: 'x' } });
    });
    view(locale, <ServicePanel account={{ ...account, allowedActions: [] }} />);
    await screen.findByTestId('overage-gaps');
    await screen.findByTestId('eligibility');
    said();
    expect(screen.getByTestId('overage-gaps').textContent).toContain(texts.gap.NO_OVERFLOW_RATE_fix);
    expect(screen.queryByTestId('confirm-stop')).toBeNull();
    expect(screen.queryByTestId('confirm-balance')).toBeNull();
    // The control names in the remedy are the ones the console shows.
    const rate = messages[locale]['supply-analytics'].rate;
    for (const name of ['set', 'hasOverflow', 'overflowLegend', 'ownOverflow'] as const) {
      expect(rate[name], name).toBeTruthy();
      expect(texts.gap.NO_OVERFLOW_RATE_fix, name).toContain(rate[name]);
    }
    expect(texts.gap.NO_OVERFLOW_RATE_fix).not.toMatch(/API/);
    expect(texts.gap.NO_OVERFLOW_RATE_fix).toContain(messages[locale].supply.quotaAdmin.overflowMetered);
  });

  it('a cost stated while the reservation is undecided is refused with a way to where it is decided', async () => {
    setCsrfToken('t');
    const row = {
      usageRecordId: 'ur', requestId: 'req', workspaceId: 'w', workspaceName: 'Team', modelId: 'm', funding: 'wallet', createdAt: at, reasons: ['COST_PENDING'],
      computedCharge: money, charged: money, writtenOff: '0.000000000', supplierCost: null, knownSupplierCost: '0.000000000', supplierCostBound: null, overflowExposure: money,
    };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const path = new URL(String(url), 'http://x').pathname;
      if (init?.method === 'POST') return respond(409, { error: { code: 'CAPACITY_IN_RECONCILE', message: 'x', details: { reservationIds: ['res'] } } });
      if (path.endsWith('/reconciliation/usage')) return respond(200, { data: [row], nextCursor: null });
      if (path.endsWith('/reconciliation/holds')) return respond(200, { data: [], nextCursor: null });
      return respond(404, { error: { code: 'NOT_FOUND', message: 'x' } });
    });
    view(locale, <Reconciliation />);
    const words = messages[locale].admin.reconciliation;
    fireEvent.click((await screen.findAllByRole('button', { name: words.resolve }))[0]!);
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(words.supplierCost), { target: { value: '1' } });
    fireEvent.change(within(dialog).getByLabelText(words.reason), { target: { value: 'invoice' } });
    fireEvent.click(within(dialog).getByRole('button', { name: words.resolve }));
    const link = await within(dialog).findByRole('link');
    expect(link.getAttribute('href')).toBe(`/${locale}/admin/supply/incidents`);
    expect(link.textContent).toContain(messages[locale].supply.reconcile.title);
    expect(dialog.textContent).toContain(messages[locale].errors.CAPACITY_IN_RECONCILE.split(messages[locale].supply.incidents.title)[0]);
    expect(dialog.textContent).not.toContain('CAPACITY_IN_RECONCILE');
  });

  it('distribution, three-way, seller balance and the cost dialogs', async () => {
    serve();
    view(
      locale,
      <>
        <DistributionPreview pool={pool} />
        <PoolShares pool={pool} />
        <PreviewResult preview={preview} poolId="pool" />
        <SharesTable shares={shares} />
        <SharesTable shares={{ ...shares, observedRequests: 0 }} />
        <WeightText weight={0} />
        {drains.map((d) => (
          <DrainText key={d.accountId} drain={d} />
        ))}
        <DrainText drain={undefined} />
        <ThreeWay account={account} />
        <ThreeWayResult data={{ ...threeWay, state: 'AGREED', missing: [] }} />
        <SupplierBalance providerId="c1" />
        <CostHints />
      </>,
    );
    await settle();
    fireEvent.click(screen.getByTestId('preview-distribution'));
    fireEvent.click(screen.getByTestId('read-balance'));
    await waitFor(() => screen.getByTestId('supplier-balance'));
    cleanup();

    const recover = aboveBound(async () => ({}));
    for (const [code, details] of [
      ['SUPPLIER_COST_ABOVE_BOUND', { supplierCostBound: money }],
      ['OVERFLOW_NOT_OPEN', { supplierCost: money }],
      ['OVERFLOW_NOT_OPEN', { supplierCost: null }],
    ] as const) {
      view(locale, recover(new ApiError(409, code, 'x', details), {}, () => {}));
      cleanup();
    }
  }, 30_000);
});

describe.each(['en', 'fa'] as const)('a connection page while its subscriptions are read (%s)', (locale) => {
  const supply = messages[locale].supply as { accounts: { create: string; displayName: string } };
  const cx = messages[locale]['supply-connections'] as { connection: { noAccounts: string; needsAccount: string } };

  /** The accounts list: its first read is held; reads after the create include the new account. */
  function holdFirstRead() {
    serve();
    const base = globalThis.fetch;
    const state = { reads: 0, created: false, release: () => {} };
    const made = { ...account, id: 'new', displayName: 'Added while loading' };
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (new URL(String(input), 'http://x').pathname !== '/api/admin/supply/accounts') return base(input, init);
      if (init?.method === 'POST') {
        state.created = true;
        return respond(201, { data: made });
      }
      state.reads += 1;
      const answer = () => respond(200, { data: state.created ? [made] : [], nextCursor: null });
      if (state.reads > 1) return answer();
      const before = answer();
      return new Promise<Response>((resolve) => (state.release = () => resolve(before)));
    });
    return state;
  }

  it('requests subscriptions of this connection only and keeps earlier pages when loading more', async () => {
    serve();
    const base = globalThis.fetch;
    const requests: (string | null)[][] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(String(input), 'http://x');
      if (url.pathname !== '/api/admin/supply/accounts') return base(input, init);
      const cursor = url.searchParams.get('cursor');
      requests.push([url.searchParams.get('providerId'), cursor]);
      const id = cursor ? 'older' : 'newer';
      return respond(200, { data: [{ ...account, providerId: 'c1', id, displayName: id }], nextCursor: cursor ? null : 'next-2' });
    });
    view(locale, <ConnectionScreen id="c1" />);
    fireEvent.click(await screen.findByTestId('connection-accounts-more'));
    await screen.findByRole('region', { name: 'older' });
    expect(screen.getByRole('region', { name: 'newer' })).toBeTruthy();
    expect(screen.queryByTestId('connection-accounts-more')).toBeNull();
    expect(requests).toEqual([['c1', null], ['c1', 'next-2']]);
  });

  it('shows loading, never "none yet"', async () => {
    holdFirstRead();
    view(locale, <ConnectionScreen id="c1" />);
    await screen.findByTestId('account-create');
    expect(screen.queryByText(cx.connection.noAccounts)).toBeNull();
    expect(screen.queryByText(cx.connection.needsAccount)).toBeNull();
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
  });

  it('shows a subscription added before the first read answered, without a reload', async () => {
    const state = holdFirstRead();
    view(locale, <ConnectionScreen id="c1" />);
    fireEvent.click(await screen.findByTestId('account-create'));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(supply.accounts.displayName), { target: { value: 'Added while loading' } });
    fireEvent.click(screen.getByTestId('account-create-submit'));
    await waitFor(() => expect(state.created).toBe(true));
    await screen.findByRole('region', { name: 'Added while loading' });
    // The older answer arrives last and changes nothing.
    state.release();
    await settle();
    expect(screen.getByRole('region', { name: 'Added while loading' })).toBeTruthy();
    expect(screen.queryByText(cx.connection.noAccounts)).toBeNull();
  });
});

describe('numbered lines of the balance form', () => {
  it.each([
    ['en', 'Currency 1 (ISO code)', 'Balance 1'],
    ['fa', 'ارز ۱ (کد ISO)', 'موجودی ۱'],
  ] as const)('uses the digits of the language (%s)', async (locale, currency, total) => {
    serve();
    view(locale, <ConfirmStop accountId="acc" kind="SELLER_BALANCE" />);
    fireEvent.click(screen.getByTestId('confirm-balance'));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText(currency, { exact: true })).toBeTruthy();
    expect(within(dialog).getByLabelText(total, { exact: true })).toBeTruthy();
  });
});
