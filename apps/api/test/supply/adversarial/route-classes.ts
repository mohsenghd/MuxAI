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

const ADMIN_ROLES = [{ role: 'ADMIN' }, { role: 'admin' }, { role: ['MEMBER'] }, { role: null }];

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
  [`POST ${ADMIN}/billing/reconciliation/holds/:id/resolve`]: 'money',
  [`POST ${ADMIN}/billing/reconciliation/usage/:id/resolve`]: 'money',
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
  [`PATCH ${ADMIN}/providers/:id`]: ['credential', { baseUrl: 'https://example.invalid/v1' }],
  [`POST ${ADMIN}/providers/:id/check`]: 'other',
  [`PUT ${ADMIN}/providers/:id/credentials`]: 'credential',
  [`DELETE ${ADMIN}/providers/:id/credentials`]: 'credential',
  [`POST ${ADMIN}/providers/:id/credit-purchases`]: 'purchase',
  // Books the difference to the recorded balance as a correction of what was bought.
  [`POST ${ADMIN}/providers/:id/confirmed-balances`]: 'purchase',
  [`POST ${ADMIN}/models`]: 'other',
  [`PATCH ${ADMIN}/models/:id`]: 'other',
  [`POST ${ADMIN}/routes`]: 'limits',
  [`PATCH ${ADMIN}/routes/:id`]: 'limits',
  [`POST ${ADMIN}/routes/:id/costs`]: 'price',
  [`PUT ${ADMIN}/routing`]: 'limits',
  [`POST ${ADMIN}/rate-limits`]: 'limits',
  [`PATCH ${ADMIN}/rate-limits/:id`]: 'limits',
  [`DELETE ${ADMIN}/rate-limits/:id`]: 'limits',
  // ---------- Operator: supply ----------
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
  [`PATCH ${SUPPLY}/accounts/:id`]: 'limits',
  [`POST ${SUPPLY}/accounts/:id/archive`]: 'protective',
  // Only what brings an account into service; taking it out works at once.
  [`POST ${SUPPLY}/accounts/:id/transition`]: ['capacity', { to: 'ACTIVE' }],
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
  ],
  [`POST ${SUPPLY}/accounts/import`]: 'purchase',
  [`POST ${SUPPLY}/pools`]: 'limits',
  [`PATCH ${SUPPLY}/pools/:id`]: 'limits',
  [`PUT ${SUPPLY}/pools/:id/members/:accountId`]: 'limits',
  [`DELETE ${SUPPLY}/pools/:id/members/:accountId`]: 'protective',
  [`POST ${SUPPLY}/quota-groups`]: 'limits',
  [`PATCH ${SUPPLY}/quota-groups/:id`]: 'limits',
  [`POST ${SUPPLY}/quota-definitions`]: 'capacity',
  [`PATCH ${SUPPLY}/quota-definitions/:id`]: 'capacity',
  [`POST ${SUPPLY}/quota-definitions/:id/archive`]: 'capacity',
  [`POST ${SUPPLY}/capacity/reservations/:id/resolve`]: 'capacity',
  [`POST ${SUPPLY}/holds`]: 'protective',
  [`POST ${SUPPLY}/holds/:id/lift`]: 'capacity',
  [`POST ${SUPPLY}/incidents/:id/acknowledge`]: 'other',
  [`POST ${SUPPLY}/incidents/:id/resolve`]: 'other',
  [`POST ${SUPPLY}/routing/policies`]: 'limits',
  [`PATCH ${SUPPLY}/routing/policies/:id`]: 'limits',
  [`POST ${SUPPLY}/routing/policies/:id/activate`]: 'limits',
  [`POST ${SUPPLY}/routing/policies/:id/discard`]: 'limits',
  [`POST ${SUPPLY}/routing/policies/:id/preview`]: 'other',
  [`POST ${SUPPLY}/routing/simulate`]: 'other',
  [`PUT ${SUPPLY}/renewals/settings`]: 'other',
  [`PUT ${SUPPLY}/workspace-profiles/:workspaceId`]: 'other',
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
  [`PATCH ${WORKSPACE}/api-keys/:id`]: 'limits',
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

export interface ClassifiedRoute extends Route {
  class: RouteClass | null;
  /** With each of them the route has to ask for the proof, if its class needs one. */
  bodies: object[];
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
      return { ...route, class: name, bodies: bodies.length > 0 ? bodies : [{}] };
    });
}

export const classifiedNames = (): string[] => Object.keys(CLASSES);
