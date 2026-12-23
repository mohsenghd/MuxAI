// Boots the billing domain on real PostgreSQL with fakes for the other domains' ports.
import { randomUUID } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';
import { expect } from 'vitest';
import {
  AUDIT_PORT,
  BILLING_PORT,
  CLOCK,
  DIRECTORY_PORT,
  emptyUsage,
  EVENT_BUS,
  NOTIFICATION_PORT,
  PRICING_PORT,
  type ApiKeyPrincipal,
  type AuditEntry,
  type AuthorizeInput,
  type BillingPort,
  type DirectoryPort,
  type DomainEvent,
  type NormalizedUsage,
  type NotificationInput,
  type PricingPort,
  type RouteAttempt,
  type SessionPrincipal,
  type UnitPrices,
  type WorkspaceSummary,
} from '@muxai/contracts';
import { createPrismaClient, type PrismaClient } from '@muxai/database';
import { PrincipalResolver } from '../../src/common/auth/principal-resolver.ts';
import { CommonModule } from '../../src/common/common.module.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { BillingDomainModule } from '../../src/domains/billing/billing.module.ts';
import { CreditService } from '../../src/domains/billing/ledger/credit.service.ts';
import { LedgerService } from '../../src/domains/billing/ledger/ledger.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { BillingSettingsService } from '../../src/domains/billing/settings.service.ts';

export const USD = 1_000_000_000n;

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
  readonly suspended = new Set<string>();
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
  readonly bus = {
    publish: (event: DomainEvent) => void this.events.push(event),
    subscribe: () => undefined,
  };
  readonly directory: Partial<DirectoryPort> = {
    getWorkspace: async (id) => this.workspace(id),
    getWorkspaces: async (ids) => ids.map((id) => this.workspace(id)),
    getUsers: async (ids) => ids.map((id) => ({ id, email: `${id}@example.test`, name: id })),
  };
  private workspace(id: string): WorkspaceSummary {
    return {
      id,
      name: `Workspace ${id}`,
      type: 'ORGANIZATION',
      status: this.suspended.has(id) ? 'SUSPENDED' : 'ACTIVE',
      isReseller: false,
      resellerWorkspaceId: null,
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
  pricingPort: PricingPort;
  pricing: PricingService;
  payments: PaymentsService;
  credits: CreditService;
  ledger: LedgerService;
  settings: BillingSettingsService;
  reconciliation: ReconciliationService;
  close(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const url = process.env.DATABASE_URL ?? '';
  if (!/\/muxai_test_[a-z0-9_]+(\?|$)/.test(url)) {
    throw new Error(
      'billing integration tests need DATABASE_URL to point at a muxai_test_* database',
    );
  }
  const fakes = new Fakes();
  const fakePorts = [
    { provide: PrincipalResolver, useClass: FakeResolver },
    { provide: DIRECTORY_PORT, useValue: fakes.directory },
    { provide: AUDIT_PORT, useValue: fakes.audit },
    { provide: NOTIFICATION_PORT, useValue: fakes.notifier },
  ];
  @Global()
  @Module({ providers: fakePorts, exports: fakePorts.map((p) => p.provide) })
  class FakePortsModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [CommonModule, FakePortsModule, BillingDomainModule],
  })
    .overrideProvider(EVENT_BUS)
    .useValue(fakes.bus)
    .overrideProvider(CLOCK)
    .useValue(fakes.clock)
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const observer = createPrismaClient({ connectionString: url, max: 3 });
  return {
    app,
    fakes,
    prisma: app.get(PrismaService).client,
    observer,
    billing: app.get<BillingPort>(BILLING_PORT),
    pricingPort: app.get<PricingPort>(PRICING_PORT),
    pricing: app.get(PricingService),
    payments: app.get(PaymentsService),
    credits: app.get(CreditService),
    ledger: app.get(LedgerService),
    settings: app.get(BillingSettingsService),
    reconciliation: app.get(ReconciliationService),
    close: async () => {
      await observer.$disconnect();
      await app.close();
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
