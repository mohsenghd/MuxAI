// Boots the billing domain on real PostgreSQL with fakes for the other domains' ports.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Global, Module, type Provider, type Type } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';
import { expect } from 'vitest';
import { findRepoRoot, loadEnv } from '@muxai/config';
import {
  AUDIT_PORT,
  BILLING_PORT,
  CLOCK,
  DIRECTORY_PORT,
  emptyUsage,
  ENTITLEMENT_PORT,
  EVENT_BUS,
  GATEWAY_DISPATCH,
  JOB_REGISTRY,
  NOTIFICATION_PORT,
  PRICING_PORT,
  ROUTE_COST_PORT,
  type ApiKeyPrincipal,
  type AuditEntry,
  type AuthorizeInput,
  type BillingPort,
  type DirectoryPort,
  type DomainEvent,
  type EntitlementPort,
  type JobEnvelope,
  type MemberSummary,
  type NanoUsd,
  type NormalizedUsage,
  type NotificationInput,
  type PricingPort,
  type RouteAttempt,
  type RouteCost,
  type SessionPrincipal,
  type UnitPrices,
  type WorkspaceSummary,
} from '@muxai/contracts';
import { createPrismaClient, type PrismaClient } from '@muxai/database';
import { PrincipalResolver } from '../../src/common/auth/principal-resolver.ts';
import { CommonModule } from '../../src/common/common.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PROCESS_ROLE } from '../../src/common/tokens.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { BillingDomainModule } from '../../src/domains/billing/billing.module.ts';
import { CorrectionsService } from '../../src/domains/billing/corrections/corrections.service.ts';

import { CreditService } from '../../src/domains/billing/ledger/credit.service.ts';
import { LedgerService } from '../../src/domains/billing/ledger/ledger.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { ResellerCreditService } from '../../src/domains/billing/reseller/reseller-credit.service.ts';
import { SubscriptionsService } from '../../src/domains/billing/subscriptions/subscriptions.service.ts';
import { BillingSettingsService } from '../../src/domains/billing/settings.service.ts';
import { withSingleConnection } from '../single-connection.ts';
import { keepSharedState } from './shared-state.ts';

export const USD = 1_000_000_000n;
/** Wire format of a USD amount: exactly nine fraction digits. */
export function usd(amount: string): string {
  const [whole = '0', fraction = ''] = amount.split('.');
  return `${whole}.${fraction.padEnd(9, '0')}`;
}

class FakeResolver extends PrincipalResolver {
  async resolveSession(request: FastifyRequest): Promise<SessionPrincipal | null> {
    const header = request.headers['x-test-principal'];
    return typeof header === 'string' ? (JSON.parse(header) as SessionPrincipal) : null;
  }
  async resolveApiKey(): Promise<ApiKeyPrincipal | null> {
    return null;
  }
}

export class Fakes {
  /** Customer workspace -> its reseller. */
  readonly resellerOf = new Map<string, string>();
  readonly resellers = new Set<string>();
  /** workspaceId:userId of people who are not active members. Everybody else is one. */
  readonly strangers = new Set<string>();
  /** Spending caps of API keys; keys without an entry have none. */
  readonly keyLimits = new Map<string, NanoUsd>();
  readonly jobs = new Map<string, (job: JobEnvelope<unknown>) => Promise<void>>();
  readonly schedules = new Map<string, number>();
  readonly suspended = new Set<string>();
  /** Requests the gateway gives up as never sent to a supplier. */
  readonly undispatched = new Set<string>();
  readonly routeCosts: RouteCost[] = [];
  readonly audits: AuditEntry[] = [];
  readonly notifications: NotificationInput[] = [];
  readonly events: DomainEvent[] = [];
  auditFails = false;
  notificationFails = false;
  /** null = real time. */
  now: Date | null = null;

  readonly clock = { now: () => this.now ?? new Date() };
  readonly audit = {
    record: async (entry: AuditEntry) => {
      if (this.auditFails) throw new Error('audit store is down');
      this.audits.push(entry);
    },
  };
  readonly notifier = {
    notify: async (input: NotificationInput) => {
      if (this.notificationFails) throw new Error('notification store is down');
      this.notifications.push(input);
    },
  };
  readonly dispatch = {
    claimUndispatched: async (ids: string[]) =>
      new Set(ids.filter((requestId) => this.undispatched.has(requestId))),
  };
  readonly routeCostPort = {
    activeRouteCosts: async (modelIds: string[]) =>
      this.routeCosts.filter((route) => modelIds.includes(route.modelId)),
  };
  readonly bus = {
    publish: (event: DomainEvent) => void this.events.push(event),
    subscribe: (type: string, handler: (event: never) => void | Promise<void>) =>
      void this.subscribers.set(type, handler),
  };
  readonly subscribers = new Map<string, (event: never) => void | Promise<void>>();
  readonly jobRegistry = {
    register: (name: string, handler: (job: JobEnvelope<unknown>) => Promise<void>) =>
      void this.jobs.set(name, handler),
    enqueue: async () => undefined,
    schedule: (name: string, seconds: number) => void this.schedules.set(name, seconds),
  };
  readonly directory: Partial<DirectoryPort> = {
    getWorkspace: async (id) => this.workspace(id),
    getWorkspaces: async (ids) => ids.map((id) => this.workspace(id)),
    getUsers: async (ids) => ids.map((id) => ({ id, email: `${id}@example.test`, name: id })),
    listResellerCustomers: async (id) =>
      [...this.resellerOf]
        .filter(([, reseller]) => reseller === id)
        .map(([c]) => this.workspace(c)),
    listMembers: async (): Promise<MemberSummary[]> => [],
    isActiveMember: async (workspaceId, userId) => !this.strangers.has(`${workspaceId}:${userId}`),
    getApiKeyNames: async (_workspaceId, ids) => new Map(ids.map((id) => [id, `Key ${id}`])),
    getApiKeySpendingLimit: async (_workspaceId, id) => this.keyLimits.get(id) ?? null,
  };
  private workspace(id: string): WorkspaceSummary {
    return {
      id,
      name: `Workspace ${id}`,
      type: 'ORGANIZATION',
      status: this.suspended.has(id) ? 'SUSPENDED' : 'ACTIVE',
      isReseller: this.resellers.has(id),
      resellerWorkspaceId: this.resellerOf.get(id) ?? null,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
  }
}

export interface Harness {
  app: NestFastifyApplication;
  fakes: Fakes;
  prisma: PrismaClient;
  /** A client with its own pool, for blocking and observing the application's connections. */
  observer: PrismaClient;
  billing: BillingPort;
  entitlements: EntitlementPort;
  subscriptions: SubscriptionsService;
  corrections: CorrectionsService;
  reseller: ResellerCreditService;
  pricingPort: PricingPort;
  pricing: PricingService;
  payments: PaymentsService;
  credits: CreditService;
  ledger: LedgerService;
  settings: BillingSettingsService;
  reconciliation: ReconciliationService;
  /** Run a registered job the way the worker does. */
  runJob(name: string): Promise<void>;
  close(): Promise<void>;
}

/** Modules and fake ports of areas that build on billing (supply economics). */
export interface HarnessExtension {
  modules?: Type[];
  ports?: Extract<Provider, { provide: unknown }>[];
  /** A pool of one: a query beside the open transaction then fails with every run. */
  singleConnection?: boolean;
}

export async function startHarness(extension: HarnessExtension = {}): Promise<Harness> {
  const url = process.env.DATABASE_URL ?? '';
  if (!/\/muxai_test_[a-z0-9_]+(\?|$)/.test(url)) {
    throw new Error(
      'billing integration tests need DATABASE_URL to point at a muxai_test_* database',
    );
  }
  const storageDir = path.join(findRepoRoot(), '.data', `test-storage-${randomUUID()}`);
  process.env.STORAGE_DIR = storageDir;
  const fakes = new Fakes();
  const fakePorts = [
    { provide: PrincipalResolver, useClass: FakeResolver },
    { provide: DIRECTORY_PORT, useValue: fakes.directory },
    { provide: AUDIT_PORT, useValue: fakes.audit },
    { provide: NOTIFICATION_PORT, useValue: fakes.notifier },
    { provide: GATEWAY_DISPATCH, useValue: fakes.dispatch },
    { provide: ROUTE_COST_PORT, useValue: fakes.routeCostPort },
    ...(extension.ports ?? []),
  ];
  @Global()
  @Module({ providers: fakePorts, exports: fakePorts.map((p) => p.provide) })
  class FakePortsModule {}

  const builder = Test.createTestingModule({
    imports: [CommonModule, FakePortsModule, BillingDomainModule, ...(extension.modules ?? [])],
  });
  if (extension.singleConnection ?? process.env.TEST_SINGLE_CONNECTION === '1')
    withSingleConnection(builder);
  const moduleRef = await builder
    .overrideProvider(EVENT_BUS)
    .useValue(fakes.bus)
    .overrideProvider(CLOCK)
    .useValue(fakes.clock)
    .overrideProvider(JOB_REGISTRY)
    .useValue(fakes.jobRegistry)
    .overrideProvider(PROCESS_ROLE)
    .useValue('worker')
    .compile();
  const env = { ...loadEnv(), LOG_LEVEL: 'silent' as const };
  const { adapter, logger } = createHttpStack(env);
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const observer = createPrismaClient({ connectionString: url, max: 3 });
  const restoreSharedState = await keepSharedState(observer);
  return {
    app,
    fakes,
    prisma: app.get(PrismaService).client,
    observer,
    billing: app.get<BillingPort>(BILLING_PORT),
    entitlements: app.get<EntitlementPort>(ENTITLEMENT_PORT),
    subscriptions: app.get(SubscriptionsService),
    corrections: app.get(CorrectionsService),
    reseller: app.get(ResellerCreditService),
    pricingPort: app.get<PricingPort>(PRICING_PORT),
    pricing: app.get(PricingService),
    payments: app.get(PaymentsService),
    credits: app.get(CreditService),
    ledger: app.get(LedgerService),
    settings: app.get(BillingSettingsService),
    reconciliation: app.get(ReconciliationService),
    runJob: async (name) => {
      const handler = fakes.jobs.get(name);
      if (!handler) throw new Error(`job ${name} is not registered`);
      await handler({ workspaceId: null, payload: {} });
    },
    close: async () => {
      await restoreSharedState();
      await observer.$disconnect();
      await app.close();
      await rm(storageDir, { recursive: true, force: true });
    },
  };
}

export async function expectReconciled(h: Harness): Promise<void> {
  expect(await h.reconciliation.findDifferences()).toEqual([]);
}

// ---------- builders ----------
export const id = (prefix: string) => `${prefix}_${randomUUID()}`;

export function session(
  workspaceId: string,
  over: Partial<SessionPrincipal> = {},
): SessionPrincipal {
  return {
    kind: 'session',
    userId: `user_${workspaceId}`,
    sessionId: 'session',
    workspaceId,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
    ...over,
  };
}
export const operator = session('ws_operator', { userId: 'operator', isPlatformOperator: true });

/** $1 per 1M tokens in and out: one token costs 1,000 nUSD. */
export const DOLLAR_PRICES: UnitPrices = {
  input: USD,
  cachedInput: USD,
  cacheWrite: USD,
  output: USD,
};
/** Tokens that cost exactly this many US cents at DOLLAR_PRICES. */
export const cents = (n: number) => n * 10_000;

export const providerUsage = (over: Partial<NormalizedUsage>): NormalizedUsage => ({
  ...emptyUsage('provider'),
  requests: 1,
  ...over,
});

export function attempt(over: Partial<RouteAttempt> = {}): RouteAttempt {
  return {
    routeId: 'route_1',
    providerId: 'provider_1',
    upstreamModel: 'upstream-model',
    startedAt: '2026-12-23T00:00:00.000Z',
    firstByteMs: 10,
    totalMs: 100,
    result: 'success',
    reachedProvider: true,
    usage: null,
    landedUnitCosts: {
      input: USD / 2n,
      cachedInput: USD / 2n,
      cacheWrite: USD / 2n,
      output: USD / 2n,
    },
    costVersionId: 'cost_1',
    ...over,
  };
}

/** Fund a wallet through the real payment workflow at 300,000 TOMAN per USD. */
export async function fund(h: Harness, workspaceId: string, usdCents: number): Promise<void> {
  const customer = session(workspaceId);
  const payment = await h.payments.create(customer, {
    purpose: 'TOPUP',
    amountToman: (BigInt(usdCents) * 3_000n).toString(),
  });
  await h.payments.submit(customer, payment.id, id('ref'));
  await h.payments.approve(operator, payment.id);
}

export async function pricedModel(h: Harness, prices: UnitPrices = DOLLAR_PRICES): Promise<string> {
  const modelId = id('model');
  await h.pricing.publishPublicPrice(null, { modelId, prices });
  return modelId;
}

export function authorizeInput(
  workspaceId: string,
  modelId: string,
  maxOutputTokens: number,
  over: Partial<AuthorizeInput> = {},
): AuthorizeInput {
  return {
    principal: { kind: 'api_key', apiKeyId: `key_${workspaceId}`, workspaceId, ownerUserId: null },
    funding: 'wallet',
    modelId,
    requestId: id('req'),
    estimate: { inputTokens: 0, maxOutputTokens },
    ...over,
  };
}

export async function balance(h: Harness, workspaceId: string) {
  const row = await h.prisma.walletBalance.findUnique({ where: { workspaceId } });
  return { available: row?.available ?? 0n, reserved: row?.reserved ?? 0n };
}

/** Legs of a request's or payment's ledger transactions, in posting order. */
export async function legs(
  h: Harness,
  where: { relatedRequestId?: string; idempotencyKey?: string },
) {
  const rows = await h.prisma.ledgerTransaction.findMany({
    where,
    include: { legs: { orderBy: { position: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((row) => ({
    type: row.type,
    legs: row.legs.map((leg) => [leg.fromAccountId, leg.toAccountId, leg.amount] as const),
  }));
}

/** Resolves once `count` backends of this database are blocked on a lock. */
export async function waitForBlockedBackends(h: Harness, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await h.observer.$queryRaw<{ blocked: number }[]>`
      SELECT COUNT(*)::int AS blocked FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.blocked ?? 0) >= count) return;
    if (Date.now() > deadline) throw new Error(`only ${String(row?.blocked)} backends are blocked`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Call an endpoint as a session principal through the real HTTP stack. */
export async function call<T = unknown>(
  h: Harness,
  principal: SessionPrincipal,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
): Promise<{ status: number; data: T; code: string | undefined; body: string }> {
  const response = await h.app.inject({
    method,
    url,
    headers: { 'x-test-principal': JSON.stringify(principal) },
    ...(payload ? { payload } : {}),
  });
  const json = (response.headers['content-type'] ?? '').toString().includes('json')
    ? response.json<{ data: T; error?: { code?: string } }>()
    : null;
  return {
    status: response.statusCode,
    data: json?.data as T,
    code: json?.error?.code,
    body: response.body,
  };
}

/** Charge exactly this many cents of usage at DOLLAR_PRICES. */
export async function spend(
  h: Harness,
  workspaceId: string,
  modelId: string,
  usdCents: number,
  over: Partial<AuthorizeInput> = {},
) {
  const auth = await h.billing.authorize(
    authorizeInput(workspaceId, modelId, cents(usdCents), over),
  );
  const usage = providerUsage({ outputTokens: cents(usdCents) });
  return h.billing.settle({
    reservationId: auth.reservationId,
    usage,
    outcome: 'completed',
    attempts: [attempt({ usage })],
  });
}
