// The real application and the real HTTP protocol of the synthetic supplier, with nothing replaced:
// the operator's own calls build the supply, customers come in through the public surfaces. Every
// attack ends with the same question: do the capacity books, the ledger and the supplier agree?
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { SUPPLY_CAPACITY_PORT } from '@muxai/contracts';
import type {
  RoutingCandidateDto,
  SessionPrincipal,
  SupplyAccountDto,
  SupplyCapacityPort,
} from '@muxai/contracts';
import type { Env } from '@muxai/config';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type AccountSpec,
  type AccountStateWire,
  type SyntheticSupplier,
} from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
import { ApiKeyService } from '../../../src/domains/identity/api-keys/api-key.service.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { setUpBilling, type Billing } from '../../studio/subscription.ts';
import { closeLeftovers } from '../capacity/leftovers.ts';

export const DAY = 86_400_000;
export const TOKEN = 'adversarial-control-token';
export const MODEL = SYNTHETIC_MODELS[0]!.id;
export const SMALL_MODEL = SYNTHETIC_MODELS[1]!.id;

export interface Customer {
  workspaceId: string;
  apiKey: string;
  admin: SessionClient;
  member: SessionClient;
  /** The admin, for calls to the services themselves. */
  principal: SessionPrincipal;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface QuotaInput {
  allowance: string;
  unit?: string;
  /** Seconds of a fixed window. */
  seconds?: number;
  supplierKey?: string;
  extra?: object;
}

export interface AccountInput {
  agreementId: string;
  poolId: string;
  quota?: QuotaInput[];
  account?: object;
  /** What the supplier itself enforces. */
  supplier?: Omit<AccountSpec, 'id'>;
  groups?: Parameters<ReturnType<typeof syntheticControl>['accounts']>[0]['groups'];
  member?: object;
  termEndsAt?: string;
  activate?: boolean;
}

export class World {
  private readonly pools = new Set<string>();
  /** Differences that suites with invented rows left in this database before this one started. */
  private readonly foreign = new Set<string>();
  private billing: Promise<Billing> | null = null;

  constructor(
    readonly t: TestApp,
    readonly supplier: SyntheticSupplier,
    readonly operator: SessionClient,
    readonly providerId: string,
  ) {}

  static async start(env: Partial<Env> = {}): Promise<World> {
    const supplier = await startSyntheticSupplier({ port: 0, controlToken: TOKEN });
    const t = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: supplier.url, ...env } });
    const operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    const { providerId } = await t.app.get(SyntheticCatalogService).ensure();
    // `ensure` leaves what is there as it is, also what another suite switched off.
    const on = { data: { enabled: true } };
    await t.db.gatewayProvider.updateMany({ where: { id: providerId }, ...on });
    for (const { id, routeId } of SYNTHETIC_MODELS) {
      await t.db.aiModel.updateMany({ where: { id }, ...on });
      await t.db.providerRoute.updateMany({ where: { id: routeId }, ...on });
    }
    await t.db.gatewayRateLimitRule.deleteMany();
    for (const model of SYNTHETIC_MODELS) {
      await t.app
        .get(PricingService)
        .publishPublicPrice(null, { modelId: model.id, prices: model.suggestedPrices });
    }
    const world = new World(t, supplier, operator, providerId);
    for (const { subject } of await world.capacity.invariants()) world.foreign.add(subject);
    return world;
  }

  async stop(): Promise<void> {
    try {
      await closeLeftovers(this.t, this.operator.me.user.id);
    } finally {
      await this.t.app.close();
      await this.supplier.close();
    }
  }

  get control(): ReturnType<typeof syntheticControl> {
    return syntheticControl(this.supplier.url, TOKEN);
  }

  get capacity(): SupplyCapacityPort {
    return this.t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  }

  // ---------- Operator ----------

  raw(method: Method, path: string, body?: object) {
    return this.operator.request(method, `/api/admin/supply${path}`, body);
  }

  async ok<R = { id: string; version: number }>(
    method: Method,
    path: string,
    body?: object,
  ): Promise<R> {
    const res = await this.raw(method, path, body);
    expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
    return res.json<{ data: R }>().data;
  }

  async supplierId(): Promise<string> {
    const { id } = await this.ok('POST', '/suppliers', {
      name: `Adversarial ${randomUUID()}`,
      billingCurrency: 'USD',
    });
    return id;
  }

  async agreement(supplierId: string, extra: object = {}): Promise<string> {
    const { id, version } = await this.ok('POST', '/agreements', {
      supplierId,
      name: `Adversarial ${randomUUID()}`,
      validFrom: at(-1),
      validTo: at(90),
      apiDistributionAllowed: true,
      capacitySharing: 'UNRESTRICTED',
      customerScope: 'ANY',
      ...extra,
    });
    await this.ok('POST', `/agreements/${id}/submit`);
    await this.ok('POST', `/agreements/${id}/approve`, {
      version,
      documentRef: 'DOC-1',
      attestation: 'I read the signed contract and it covers this use.',
    });
    return id;
  }

  /** Only for the workspaces named: other suites leave accounts of the same provider behind. */
  async pool(workspaceIds: string[], extra: object = {}): Promise<string> {
    const { id } = await this.ok('POST', '/pools', {
      name: `Adversarial ${randomUUID()}`,
      authorizedWorkspaceIds: workspaceIds,
      ...extra,
    });
    this.pools.add(id);
    return id;
  }

  async account(input: AccountInput): Promise<string> {
    const { id } = await this.ok<SupplyAccountDto>('POST', '/accounts', {
      displayName: `Adversarial ${randomUUID()}`,
      agreementId: input.agreementId,
      providerId: this.providerId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      ...input.account,
    });
    const [created] = await this.control.accounts({
      ...(input.groups ? { groups: input.groups } : {}),
      accounts: [{ ...input.supplier, id: supplierName(id) }],
    });
    await this.ok('PUT', `/accounts/${id}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey: created!.apiKey } },
    });
    const term = await this.ok('POST', `/accounts/${id}/terms`, {
      startsAt: at(-1),
      endsAt: input.termEndsAt ?? at(29),
      purchasedAt: at(-1),
      currency: 'USD',
      price: '20',
    });
    for (const quota of input.quota ?? [{ allowance: '100' }]) await this.quota(id, quota);
    await this.ok('POST', '/cost-rates', {
      accountId: id,
      termId: term.id,
      allowance: '1000000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 8_000,
    });
    const check = await this.ok<{ ok: boolean; detail: string | null }>(
      'POST',
      `/accounts/${id}/verify`,
    );
    // Some connections have no free check; then the operator says that the account is ready.
    if (check.detail === 'connection_check_not_supported')
      await this.ok('POST', `/accounts/${id}/transition`, { to: 'READY', reason: 'checked' });
    else expect(check, JSON.stringify(check)).toMatchObject({ ok: true });
    await this.ok('PUT', `/pools/${input.poolId}/members/${id}`, input.member ?? {});
    if (input.activate !== false) await this.activate(id);
    return id;
  }

  quota(scopeId: string, quota: QuotaInput, scope = 'ACCOUNT') {
    return this.ok('POST', '/quota-definitions', {
      scope,
      scopeId,
      unit: quota.unit ?? 'REQUESTS',
      window: { kind: 'FIXED', seconds: quota.seconds ?? 86_400 },
      allowance: quota.allowance,
      ...(quota.supplierKey ? { supplierKey: quota.supplierKey } : {}),
      ...quota.extra,
    });
  }

  async activate(id: string): Promise<void> {
    await this.ok('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'ready to serve' });
    await this.ok('POST', `/accounts/${id}/routing`, { enabled: true });
  }

  async strategy(poolId: string, strategy: string, config: object = {}): Promise<void> {
    const { id } = await this.ok('POST', '/routing/policies', {
      scope: 'POOL',
      scopeId: poolId,
      strategy,
      config,
    });
    await this.ok('POST', `/routing/policies/${id}/activate`);
  }

  /** Takes the pool out of routing, so the next scenario of the file starts alone. */
  async retire(poolId: string): Promise<void> {
    await this.ok('PATCH', `/pools/${poolId}`, { status: 'PAUSED' });
    this.pools.delete(poolId);
  }

  /** Also what a failed test left behind. */
  async retireAll(): Promise<void> {
    for (const poolId of [...this.pools]) await this.retire(poolId);
  }

  /** One supplier, one approved agreement, one pool for the customer, `count` equal accounts. */
  async supply(
    customer: Customer | Customer[],
    count: number,
    input: Partial<AccountInput> = {},
  ): Promise<{ supplierId: string; agreementId: string; poolId: string; accounts: string[] }> {
    const supplierId = await this.supplierId();
    const agreementId = await this.agreement(supplierId);
    const poolId = await this.pool([customer].flat().map((c) => c.workspaceId));
    const accounts: string[] = [];
    for (let i = 0; i < count; i += 1)
      accounts.push(await this.account({ agreementId, poolId, ...input }));
    return { supplierId, agreementId, poolId, accounts };
  }

  // ---------- Customers ----------

  async customer(options: { funded?: boolean; seats?: boolean } = {}): Promise<Customer> {
    const { t } = this;
    const user = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, user);
    const principal: SessionPrincipal = {
      kind: 'session',
      userId: user.userId,
      sessionId: 'test',
      workspaceId,
      role: 'ADMIN',
      isPlatformOperator: false,
      workspaceIsReseller: false,
    };
    if (options.funded !== false) await this.fund({ principal });
    const other = await addMember(t, workspaceId);
    if (options.seats) {
      // Studio is paid by a subscription seat, never by the wallet.
      const { subscribe } = await (this.billing ??= setUpBilling(t.app));
      await subscribe(principal, user.userId);
      await subscribe(principal, other.userId);
    }
    const key = await t.app.get(ApiKeyService).create(workspaceId, principal, { name: 'k' });
    return {
      workspaceId,
      apiKey: key.secret,
      admin: await login(t, user),
      member: await login(t, other),
      principal,
    };
  }

  async fund({ principal }: Pick<Customer, 'principal'>): Promise<void> {
    const payments = this.t.app.get(PaymentsService);
    const payment = await payments.create(principal, { purpose: 'TOPUP', amountToman: '30000000' });
    await payments.submit(principal, payment.id, `ref-${randomUUID()}`);
    await payments.approve({ ...principal, isPlatformOperator: true }, payment.id);
  }

  chat(customer: Pick<Customer, 'apiKey'>, extra: object = {}) {
    return this.t.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${customer.apiKey}` },
      payload: chatBody(extra),
    });
  }

  /** Why the newest request of the customer went where it did, for the message of a failed check. */
  async why({ workspaceId }: Pick<Customer, 'workspaceId'>, accountIds: string[]): Promise<string> {
    const decision = await this.t.db.supplyRoutingDecision.findFirst({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
    const candidates = (decision?.candidates ?? []) as unknown as RoutingCandidateDto[];
    const own = candidates.filter((c) => c.accountId === null || accountIds.includes(c.accountId));
    return JSON.stringify({ model: decision?.modelId, outcome: decision?.outcome, own });
  }

  /** Both clocks, as time passes everywhere. */
  async advance(ms: number): Promise<void> {
    this.t.clock.advance(ms);
    await this.control.clock({ advanceMs: ms });
  }

  // ---------- Evidence ----------

  async supplierSide(accountId: string): Promise<AccountStateWire> {
    const { accounts } = await this.control.state();
    const found = accounts.find((account) => account.id === supplierName(accountId));
    if (!found) throw new Error(`the supplier does not know ${accountId}`);
    return found;
  }

  /** The same for the connections of ordinary metered routes. */
  async supplierSideOf(...routes: { supplierAccount: string }[]): Promise<{ accepted: number }> {
    const names = new Set(routes.map((route) => route.supplierAccount));
    const { accounts } = await this.control.state();
    return { accepted: accounts.reduce((n, a) => n + (names.has(a.id) ? a.accepted : 0), 0) };
  }

  /** Requests the supplier accepted, over all the accounts named. */
  async accepted(accountIds: string[]): Promise<number> {
    const names = new Set(accountIds.map(supplierName));
    const { accounts } = await this.control.state();
    return accounts.reduce((sum, a) => sum + (names.has(a.id) ? a.accepted : 0), 0);
  }

  reservations(accountIds: string[]) {
    return this.t.db.supplyCapacityReservation.findMany({
      where: { accountId: { in: accountIds } },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** What the two sweepers of a worker do. */
  async sweep(): Promise<void> {
    await this.t.app.get(CapacityReservationsService).sweepExpired();
    await this.t.app.get(ReservationsService).sweepExpired();
  }

  /** What S05 section 8 finds wrong; anything that was not there at the start counts. */
  async differences() {
    return (await this.capacity.invariants()).filter((d) => !this.foreign.has(d.subject));
  }

  /** Both books are correct, and no hold of the workspace or the accounts is still open. */
  async expectClosedBooks(customer: Pick<Customer, 'workspaceId'>, accountIds: string[]) {
    const { db, app } = this.t;
    expect(await this.differences()).toEqual([]);
    expect(await app.get(ReconciliationService).findDifferences()).toEqual([]);
    const { workspaceId } = customer;
    expect(await db.reservation.count({ where: { workspaceId, status: 'HELD' } })).toBe(0);
    expect(
      await db.supplyCapacityReservation.count({
        where: { accountId: { in: accountIds }, state: 'HELD' },
      }),
    ).toBe(0);
    const records = await db.usageRecord.findMany({ where: { workspaceId } });
    expect(new Set(records.map((r) => r.requestId)).size, 'one usage record per request').toBe(
      records.length,
    );
  }
}

export const at = (days: number): string => new Date(Date.now() + days * DAY).toISOString();
export const supplierName = (accountId: string): string => accountId.replaceAll(/[^a-z0-9]/gi, '');

export const chatBody = (extra: object = {}): object => ({
  model: MODEL,
  max_tokens: 60,
  messages: [{ role: 'user', content: 'Hello' }],
  ...extra,
});
