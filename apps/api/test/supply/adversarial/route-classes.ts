// What every state-changing route of operators, workspace admins and resellers does. The routes
// come from the Nest route table; this list only says what each one means, and a route that is
// missing here fails `second-factor.test.ts`, so a new one cannot go unclassified.
import { listRoutes, type Route } from '../../isolation/route-map.ts';
import type { TestApp } from '../../identity/helpers.ts';

/**
 * These need a recent proof of the second factor. `credential` is also whatever gives somebody admin
 * rights over a workspace or hands it to another party: they can make a key that spends its wallet.
 */
export const SENSITIVE = [
  'money',
  'price',
  'purchase',
  'agreement',
  'credential',
  'capacity',
] as const;
export type RouteClass =
  /** `price`: changes what somebody will owe; `capacity`: how much a supplier will be asked for. */
  | (typeof SENSITIVE)[number]
  /** Limits, pools and routing. */
  | 'limits'
  /** Takes something away (suspend, reject, remove): has to work at once. */
  | 'protective'
  | 'other';

/** `[class, ...bodies]`: a route with a condition has to ask for the proof for each of them. */
type Entry = RouteClass | [RouteClass, ...object[]];

const ADMIN = '/api/admin';
const SUPPLY = '/api/admin/supply';
const WORKSPACE = '/api/workspaces/current';

/** Nothing but the exact word stops something; whatever else is sent there has to ask. */
const NOT_FALSE = [true, 'true', 'false', 0, 1, null, [false], { value: false }];
const enabledUnlessFalse = NOT_FALSE.map((enabled) => ({ enabled }));

/** Project, region and whether a key is needed at all; replacing them with nothing counts too. */
const ANY_OPTIONS = [{ requiresApiKey: false }, { project: 'another' }, {}, null, [], 'x'];
const changedOptions = [
  ...ANY_OPTIONS.map((options) => ({ options })),
  { enabled: false, options: {} },
  { enabled: false, options: null },
];

const ADMIN_ROLES = [{ role: 'ADMIN' }, { role: 'admin' }, { role: ['MEMBER'] }, { role: null }];

/** Vouching for a credential nobody can check; the word of an operator, whatever stands in it. */
const ATTESTED = [
  { evidence: 'SELLER_CONFIRMATION', reference: 'letter 12' },
  null,
  false,
  {},
  '',
].map((attestation) => ({ to: 'READY', attestation }));

/** One model of a connection; only the exact word leaves it switched off. */
const MODEL = { modelId: 'nothing', upstreamModel: 'nothing' };
const OFF = { ...MODEL, enabled: false };

/** Stating a cost, with and without the confirmation of one above the bound. */
const COST_BODIES = [{}, { confirmAboveBound: true }, { confirmAboveBound: false }];

const OUT_OF_SERVICE = ['READY', 'PENDING_VERIFICATION', 'MAINTENANCE', 'SUSPENDED', 'DISABLED'];

const CLASSES: Record<string, Entry> = {
  // ---------- Operator: people and workspaces ----------
  [`POST ${ADMIN}/access-requests/:id/handle`]: 'other',
  [`POST ${ADMIN}/users/:id/delete`]: 'other',
  [`POST ${ADMIN}/users/:id/operator`]: ['credential', { enabled: true }],
  [`POST ${ADMIN}/users/:id/password-reset`]: 'credential',
  [`POST ${ADMIN}/users/:id/second-factor/reset`]: 'credential',
  [`POST ${ADMIN}/workspaces`]: 'other',
  [`POST ${ADMIN}/workspaces/:id/admin-invitation`]: 'credential',
  [`POST ${ADMIN}/workspaces/:id/delete`]: 'other',
  [`POST ${ADMIN}/workspaces/:id/link-reseller`]: 'credential',
  [`POST ${ADMIN}/workspaces/:id/reactivate`]: 'credential',
  [`POST ${ADMIN}/workspaces/:id/reseller`]: 'other',
  [`POST ${ADMIN}/workspaces/:id/suspend`]: 'protective',
  [`POST ${ADMIN}/workspaces/:id/unlink-reseller`]: 'other',
  // ---------- Operator: billing ----------
  [`PATCH ${ADMIN}/billing/settings`]: [
    'price',
    { payee: {} },
    { tomanPerUsd: '1' },
    { taxBps: 0 },
    { defaultTargetMarginBps: 0 },
    { confirmExchangeRate: true },
    { exchangeRate: {} },
    // Hidden behind something harmless, or a field nobody has thought about yet.
    { alerts: {}, taxBps: 0 },
    { somethingNew: 1 },
  ],
  [`POST ${ADMIN}/billing/adjustments`]: 'money',
  [`POST ${ADMIN}/billing/grants`]: 'money',
  // Both charge a customer or give held money back, and record what the supplier cost.
  [`POST ${ADMIN}/billing/reconciliation/holds/:id/resolve`]: ['money', ...COST_BODIES],
  [`POST ${ADMIN}/billing/reconciliation/usage/:id/resolve`]: ['money', ...COST_BODIES],
  [`POST ${ADMIN}/billing/reversals`]: 'money',
  [`POST ${ADMIN}/billing/usage/:id/refund`]: 'money',
  [`POST ${ADMIN}/payments/:id/approve`]: 'money',
  [`POST ${ADMIN}/payments/:id/refund`]: 'money',
  [`POST ${ADMIN}/payments/:id/reject`]: 'protective',
  [`POST ${ADMIN}/subscriptions/:id/cancel`]: 'protective',
  [`POST ${ADMIN}/plans`]: 'price',
  [`PUT ${ADMIN}/plans/:id`]: 'price',
  // Only taking a plan off sale works at once.
  [`POST ${ADMIN}/plans/:id/status`]: ['price', { active: true }, {}, { active: 'false' }],
  [`POST ${ADMIN}/pricing`]: 'price',
  [`POST ${ADMIN}/pricing/volume-discounts`]: 'price',
  [`POST ${ADMIN}/pricing/withdraw`]: 'price',
  [`PUT ${ADMIN}/pricing/models/:modelId/margin`]: 'price',
  // ---------- Operator: providers and catalog ----------
  // Creating stores no key, and a new address drops the stored one.
  [`POST ${ADMIN}/providers`]: 'other',
  // A stopped provider keeps its key: turning it on again is all it takes to serve.
  [`PATCH ${ADMIN}/providers/:id`]: [
    'credential',
    { baseUrl: 'https://example.invalid/v1' },
    ...enabledUnlessFalse,
    ...changedOptions,
    { supplyType: 'SUBSCRIPTION_CAPACITY' },
    { supplyAgreementId: 'nothing' },
    // Without an agreement no agreement refuses anything.
    { supplyAgreementId: null },
    { name: 'New name', enabled: true },
    { enabled: false, supplyAgreementId: null },
    { enabled: false, baseUrl: 'https://example.invalid/v1' },
  ],
  [`POST ${ADMIN}/providers/:id/check`]: 'other',
  // Asks the seller and shows the answer.
  [`POST ${ADMIN}/providers/:id/supplier-balance`]: 'other',
  [`PUT ${ADMIN}/providers/:id/credentials`]: 'credential',
  [`DELETE ${ADMIN}/providers/:id/credentials`]: 'credential',
  [`POST ${ADMIN}/providers/:id/credit-purchases`]: 'purchase',
  // Books the difference to the recorded balance as a correction of what was bought.
  [`POST ${ADMIN}/providers/:id/confirmed-balances`]: 'purchase',
  [`POST ${ADMIN}/models`]: 'other',
  [`PATCH ${ADMIN}/models/:id`]: [
    'capacity',
    ...enabledUnlessFalse,
    { displayName: 'New name', enabled: true },
  ],
  [`POST ${ADMIN}/routes`]: 'limits',
  [`PATCH ${ADMIN}/routes/:id`]: [
    'capacity',
    ...enabledUnlessFalse,
    ...changedOptions,
    { priority: 0, enabled: true },
  ],
  [`POST ${ADMIN}/routes/:id/costs`]: 'price',
  [`PUT ${ADMIN}/routing`]: 'limits',
  [`POST ${ADMIN}/rate-limits`]: 'limits',
  [`PATCH ${ADMIN}/rate-limits/:id`]: 'limits',
  [`DELETE ${ADMIN}/rate-limits/:id`]: 'limits',
  // ---------- Operator: supply ----------
  // Created switched off and without a credential.
  [`POST ${SUPPLY}/connections`]: 'other',
  // Everything but the name decides what is bought and how it is counted.
  [`PATCH ${SUPPLY}/connections/:id`]: [
    'capacity',
    { commercialMode: 'HYBRID' },
    { unknown: 1 },
    { name: 'New name', commercialMode: 'HYBRID' },
  ],
  [`PUT ${SUPPLY}/connections/:id/models`]: [
    'capacity',
    { models: [{ ...MODEL, enabled: true }] },
    { models: [{ ...MODEL, enabled: 'false' }] },
    { models: [MODEL] },
    { models: [OFF, { ...MODEL, enabled: true }] },
    { models: [null] },
    { models: null },
    {},
  ],
  [`POST ${SUPPLY}/connections/:id/enabled`]: ['capacity', {}, ...enabledUnlessFalse],
  [`POST ${SUPPLY}/suppliers`]: 'other',
  [`PATCH ${SUPPLY}/suppliers/:id`]: 'other',
  [`POST ${SUPPLY}/plans`]: 'other',
  [`PATCH ${SUPPLY}/plans/:id`]: 'other',
  // A draft or suspended agreement covers nothing before somebody approves exactly that version.
  [`POST ${SUPPLY}/agreements`]: 'other',
  [`PATCH ${SUPPLY}/agreements/:id`]: 'other',
  [`POST ${SUPPLY}/agreements/:id/submit`]: 'other',
  [`POST ${SUPPLY}/agreements/:id/approve`]: 'agreement',
  [`POST ${SUPPLY}/agreements/:id/suspend`]: 'protective',
  [`POST ${SUPPLY}/agreements/:id/terminate`]: 'protective',
  [`POST ${SUPPLY}/accounts`]: 'other',
  // Whom the account is reserved for; every other field stays a limit.
  [`PATCH ${SUPPLY}/accounts/:id`]: [
    'capacity',
    { dedicatedWorkspaceId: null },
    { dedicatedWorkspaceId: 'nothing' },
    { dedicatedWorkspaceId: false },
    { dedicatedWorkspaceId: [] },
    { displayName: 'New name', dedicatedWorkspaceId: null },
  ],
  [`POST ${SUPPLY}/accounts/:id/archive`]: 'protective',
  // Only what brings an account into service; taking it out works at once.
  [`POST ${SUPPLY}/accounts/:id/transition`]: ['capacity', { to: 'ACTIVE' }, ...ATTESTED],
  [`POST ${SUPPLY}/accounts/:id/routing`]: ['capacity', { enabled: true }],
  [`POST ${SUPPLY}/accounts/:id/verify`]: 'other',
  [`POST ${SUPPLY}/accounts/:id/refresh-quota`]: 'other',
  [`POST ${SUPPLY}/accounts/:id/snapshots`]: 'capacity',
  [`POST ${SUPPLY}/accounts/:id/terms`]: 'purchase',
  [`POST ${SUPPLY}/accounts/:id/renewals`]: 'purchase',
  [`PUT ${SUPPLY}/accounts/:id/credential`]: 'credential',
  [`POST ${SUPPLY}/accounts/:id/credential/link`]: 'credential',
  [`DELETE ${SUPPLY}/accounts/:id/credential`]: 'protective',
  [`POST ${SUPPLY}/accounts/bulk`]: [
    'capacity',
    { action: 'enable_routing' },
    { action: 'transition', to: 'ACTIVE' },
    // The same as putting each of them in on its own.
    { action: 'add_to_pool' },
    { action: 'add_to_pool', poolId: 'nothing', accountIds: ['nothing'] },
    { action: 'add_to_pool', enabled: false },
    { action: 'transition', to: 'ACTIVE', enabled: false },
  ],
  [`POST ${SUPPLY}/accounts/import`]: 'purchase',
  [`POST ${SUPPLY}/pools`]: 'limits',
  // Starting it again, and who may use what is in it.
  [`PATCH ${SUPPLY}/pools/:id`]: [
    'capacity',
    ...['ACTIVE', 'active', 'paused', ' PAUSED', null, 1, true, ['PAUSED'], {}].map((status) => ({
      status,
    })),
    { authorizedWorkspaceIds: ['nothing'] },
    { authorizedWorkspaceIds: null },
    { dedicatedWorkspaceId: 'nothing' },
    { dedicatedWorkspaceId: null },
    // Lets others use what is reserved for one workspace.
    ...NOT_FALSE.map((sharedOverflowAllowed) => ({ sharedOverflowAllowed })),
    { name: 'New name', status: 'ACTIVE' },
    { status: 'PAUSED', authorizedWorkspaceIds: null },
    { status: 'ARCHIVED', dedicatedWorkspaceId: null },
  ],
  // Whoever says nothing about `enabled` puts the account into service.
  [`PUT ${SUPPLY}/pools/:id/members/:accountId`]: [
    'capacity',
    {},
    { weight: 1, priority: 0 },
    ...enabledUnlessFalse,
  ],
  [`DELETE ${SUPPLY}/pools/:id/members/:accountId`]: 'protective',
  [`POST ${SUPPLY}/quota-groups`]: 'limits',
  [`PATCH ${SUPPLY}/quota-groups/:id`]: 'limits',
  [`POST ${SUPPLY}/quota-definitions`]: 'capacity',
  [`PATCH ${SUPPLY}/quota-definitions/:id`]: 'capacity',
  [`POST ${SUPPLY}/quota-definitions/:id/archive`]: 'capacity',
  // What an operator vouches for lets an account serve that its seller could bill beyond the bundle.
  [`POST ${SUPPLY}/accounts/:id/overage/confirmations`]: [
    'capacity',
    {},
    { kind: 'HARD_STOP_ENABLED' },
    { kind: 'SELLER_BALANCE', exposure: '0' },
  ],
  [`POST ${SUPPLY}/accounts/:id/overage/withdraw`]: 'protective',
  // Tells operators something and stops nothing.
  [`PUT ${SUPPLY}/accounts/:id/balance-thresholds`]: 'other',
  // How much metered use beyond prepaid capacity may cost.
  [`POST ${SUPPLY}/overflow-caps`]: 'capacity',
  [`PATCH ${SUPPLY}/overflow-caps/:id`]: ['capacity', {}, { cap: '0' }, { validTo: null }],
  [`POST ${SUPPLY}/overflow-caps/:id/lower`]: 'protective',
  [`POST ${SUPPLY}/overflow-caps/:id/archive`]: 'capacity',
  [`POST ${SUPPLY}/capacity/reservations/:id/resolve`]: 'capacity',
  [`POST ${SUPPLY}/holds`]: 'protective',
  [`POST ${SUPPLY}/holds/:id/lift`]: 'capacity',
  [`POST ${SUPPLY}/incidents/:id/acknowledge`]: 'other',
  // The account is used again for the model its supplier had refused.
  [`POST ${SUPPLY}/incidents/:id/resolve`]: [
    'capacity',
    {},
    { resolution: 'The supplier offers the model again.' },
  ],
  // A draft decides nothing; the live policy carries the minimum margin of the pool.
  [`POST ${SUPPLY}/routing/policies`]: 'limits',
  [`PATCH ${SUPPLY}/routing/policies/:id`]: 'limits',
  [`POST ${SUPPLY}/routing/policies/:id/activate`]: 'price',
  [`POST ${SUPPLY}/routing/policies/:id/discard`]: 'limits',
  [`POST ${SUPPLY}/routing/policies/:id/preview`]: 'other',
  [`POST ${SUPPLY}/routing/simulate`]: 'other',
  [`POST ${SUPPLY}/routing/preview-distribution`]: 'other',
  [`PUT ${SUPPLY}/renewals/settings`]: 'other',
  // Segment and tags decide which agreements cover the workspace.
  [`PUT ${SUPPLY}/workspace-profiles/:workspaceId`]: [
    'agreement',
    {},
    { segment: null, dataTags: [], dedicatedMode: 'SHARED_ONLY' },
  ],
  [`POST ${SUPPLY}/expenses`]: 'purchase',
  [`POST ${SUPPLY}/expenses/:id/reverse`]: 'purchase',
  [`POST ${SUPPLY}/cost-rates`]: 'price',
  // ---------- Workspace admins and resellers ----------
  'POST /api/reseller/credit/transfers': 'money',
  'POST /api/reseller/customers': 'other',
  'POST /api/reseller/customers/:id/admin-invitation': 'credential',
  // Checkout and renewal issue a payment request that an operator approves; the wallet is not debited.
  'POST /api/subscriptions': 'money',
  'POST /api/subscriptions/:id/renew': 'money',
  'POST /api/subscriptions/:id/cancel': 'protective',
  'POST /api/subscriptions/:id/seats/:seatId/assign': 'other',
  'POST /api/subscriptions/:id/seats/:seatId/unassign': 'other',
  // Announces a bank transfer; an operator decides about it.
  'POST /api/billing/payments': 'other',
  'POST /api/billing/payments/:id/proof': 'other',
  'POST /api/billing/payments/:id/submit': 'other',
  'PUT /api/billing/budgets/workspace': 'limits',
  'DELETE /api/billing/budgets/workspace': 'limits',
  'PUT /api/billing/budgets/members/:userId': 'limits',
  'DELETE /api/billing/budgets/members/:userId': 'limits',
  // The secret that spends the wallet.
  [`POST ${WORKSPACE}/api-keys`]: 'credential',
  [`POST ${WORKSPACE}/api-keys/:id/rotate`]: 'credential',
  [`POST ${WORKSPACE}/api-keys/:id/revoke`]: 'protective',
  // An expired key comes back to life and a capped one spends without a cap.
  [`PATCH ${WORKSPACE}/api-keys/:id`]: [
    'credential',
    { expiresAt: null },
    { expiresAt: '2099-01-01T00:00:00.000Z' },
    { spendingLimit: null },
    { spendingLimit: '1000' },
    { allowedModels: null },
    { ownerUserId: null },
    { name: 'New name', spendingLimit: null },
    { somethingNew: 1 },
  ],
  [`POST ${WORKSPACE}/rate-limits`]: 'limits',
  [`PATCH ${WORKSPACE}/rate-limits/:id`]: 'limits',
  [`DELETE ${WORKSPACE}/rate-limits/:id`]: 'limits',
  [`PATCH ${WORKSPACE}`]: 'other',
  [`POST ${WORKSPACE}/deletion`]: 'other',
  [`DELETE ${WORKSPACE}/deletion`]: 'other',
  // Only what does not say exactly MEMBER.
  [`POST ${WORKSPACE}/invitations`]: ['credential', ...ADMIN_ROLES],
  [`POST ${WORKSPACE}/invitations/:id/resend`]: 'credential',
  [`POST ${WORKSPACE}/invitations/:id/revoke`]: 'protective',
  [`PATCH ${WORKSPACE}/members/:userId`]: ['credential', ...ADMIN_ROLES],
  [`DELETE ${WORKSPACE}/members/:userId`]: 'protective',
  [`POST ${WORKSPACE}/members/:userId/suspend`]: 'protective',
  [`POST ${WORKSPACE}/members/:userId/reactivate`]: 'credential',
};

/**
 * What has to work at once, without a proof, on a guarded route or right beside one: stop
 * something, or change what gives nobody anything. `protective` routes are not listed, they never ask.
 */
const AT_ONCE: Record<string, object[]> = {
  [`PATCH ${ADMIN}/billing/settings`]: [{ alerts: {} }],
  [`POST ${ADMIN}/plans/:id/status`]: [{ active: false }],
  [`PATCH ${ADMIN}/providers/:id`]: [
    { enabled: false },
    { name: 'New name' },
    { name: 'New name', enabled: false },
    { lowBalanceThreshold: null },
  ],
  [`PATCH ${ADMIN}/models/:id`]: [{ enabled: false }, { displayName: 'New name' }],
  [`PATCH ${ADMIN}/routes/:id`]: [
    { enabled: false },
    { priority: 5 },
    { priority: 5, enabled: false },
    { maxConcurrency: 5 },
  ],
  [`POST ${ADMIN}/providers/:id/supplier-balance`]: [{}],
  [`POST ${SUPPLY}/connections`]: [{}, { name: 'New name', enabled: true }],
  [`PATCH ${SUPPLY}/connections/:id`]: [{ name: 'New name' }],
  [`PUT ${SUPPLY}/connections/:id/models`]: [{ models: [] }, { models: [OFF, OFF] }],
  [`POST ${SUPPLY}/connections/:id/enabled`]: [{ enabled: false }],
  [`POST ${SUPPLY}/routing/preview-distribution`]: [{}],
  [`PUT ${SUPPLY}/accounts/:id/balance-thresholds`]: [{ thresholds: [] }],
  // Limits, open by decision.
  [`PATCH ${SUPPLY}/accounts/:id`]: [
    { displayName: 'New name' },
    { maxConcurrency: 1 },
    { quotaGroupId: null },
  ],
  [`POST ${SUPPLY}/accounts/:id/transition`]: OUT_OF_SERVICE.map((to) => ({ to })),
  [`POST ${SUPPLY}/accounts/:id/routing`]: [{ enabled: false }],
  [`POST ${SUPPLY}/accounts/bulk`]: [
    ...OUT_OF_SERVICE.map((to) => ({ action: 'transition', to })),
    { action: 'disable_routing' },
    { action: 'remove_from_pool' },
    { action: 'archive' },
    { action: 'set_warning_days' },
  ],
  [`PATCH ${SUPPLY}/pools/:id`]: [
    { status: 'PAUSED' },
    { status: 'ARCHIVED' },
    { sharedOverflowAllowed: false },
    { name: 'New name' },
    { name: 'New name', status: 'PAUSED' },
  ],
  [`PUT ${SUPPLY}/pools/:id/members/:accountId`]: [
    { enabled: false },
    { enabled: false, weight: 1, priority: 0 },
  ],
  [`POST ${SUPPLY}/incidents/:id/acknowledge`]: [{}],
  [`POST ${SUPPLY}/accounts/import`]: [{ dryRun: true }],
  [`PATCH ${WORKSPACE}/api-keys/:id`]: [{ name: 'New name' }],
  [`POST ${WORKSPACE}/invitations`]: [{ role: 'MEMBER' }],
  [`PATCH ${WORKSPACE}/members/:userId`]: [{ role: 'MEMBER' }],
};

export interface ClassifiedRoute extends Route {
  class: RouteClass | null;
  /** With each of them the route has to ask for the proof, if its class needs one. */
  bodies: object[];
  /** With each of these it must not ask. */
  atOnce: object[];
}

/** Every route that changes something and belongs to an operator, an admin or a reseller. */
export function privilegedRoutes(t: TestApp): ClassifiedRoute[] {
  const surfaces = ['operator', 'admin', 'reseller'];
  return listRoutes(t)
    .filter((route) => route.method !== 'GET' && surfaces.includes(route.access))
    .map((route) => {
      const [name, ...bodies] = [CLASSES[route.name] ?? null].flat() as [
        RouteClass | null,
        ...object[],
      ];
      return {
        ...route,
        class: name,
        bodies: bodies.length > 0 ? bodies : [{}],
        atOnce: name === 'protective' ? [{}] : (AT_ONCE[route.name] ?? []),
      };
    });
}

export const classifiedNames = (): string[] => [
  ...new Set([...Object.keys(CLASSES), ...Object.keys(AT_ONCE)]),
];
