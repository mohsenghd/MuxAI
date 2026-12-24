// The capacity engine on real PostgreSQL with a controlled clock. The directory (accounts, groups,
// agreements) and the audit log are in-memory fakes; nothing about capacity is faked.
import { randomUUID } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import { loadEnv } from '@muxai/config';
import {
  AUDIT_PORT,
  CLOCK,
  DIRECTORY_PORT,
  emptyUsage,
  EVENT_BUS,
  JOB_REGISTRY,
  SUPPLY_CONNECTION_PORT,
  SUPPLY_DIRECTORY_PORT,
} from '@muxai/contracts';
import type {
  ApiKeyPrincipal,
  AuditEntry,
  AuditWriteOptions,
  CapacityEstimate,
  CapacityReserveInput,
  CapacityReserveResult,
  CapacityScopes,
  CapacitySettleInput,
  DirectoryPort,
  DomainEvent,
  JobEnvelope,
  NormalizedUsage,
  QuotaWindowView,
  SessionPrincipal,
  SupplierBalanceReport,
  SupplierQuotaReport,
  Supported,
  SupplyAccountState,
  SupplyCapacityPort,
  SupplyDirectoryPort,
  UserSummary,
} from '@muxai/contracts';
import type { Prisma, PrismaClient, SupplyQuotaDefinition } from '@muxai/database';
import { PrincipalResolver } from '../../../src/common/auth/principal-resolver.ts';
import { CommonModule } from '../../../src/common/common.module.ts';
import { configureApp, createHttpStack } from '../../../src/common/http/configure-app.ts';
import { PrismaService } from '../../../src/common/prisma.service.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../src/common/tokens.ts';
import { createUser, startTestApp } from '../../identity/helpers.ts';
import { withSingleConnection } from '../../single-connection.ts';
import { closeLeftovers, openOverflows } from './leftovers.ts';
import { SupplyCapacityModule } from '../../../src/domains/supply/capacity/capacity.module.ts';
import { SUPPLY_BALANCE_PORT } from '../../../src/domains/supply/economics/balance-port.ts';
import { SellerBalancesService } from '../../../src/domains/supply/economics/seller-balances.service.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import { CapacityService } from '../../../src/domains/supply/capacity/capacity.service.ts';

export const START = new Date('2026-03-01T00:00:00.000Z');
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const MODEL = 'model-a';

class HeaderResolver extends PrincipalResolver {
  async resolveSession(request: FastifyRequest): Promise<SessionPrincipal | null> {
    const header = request.headers['x-test-principal'];
    return typeof header === 'string' ? (JSON.parse(header) as SessionPrincipal) : null;
  }
  async resolveApiKey(): Promise<ApiKeyPrincipal | null> {
    return null;
  }
}

export class World {
  now = START;
  readonly accounts = new Map<string, CapacityScopes>();
  readonly audits: AuditEntry[] = [];
  auditFails = false;
  readonly events: DomainEvent[] = [];
  readonly states = new Map<string, SupplyAccountState>();
  readonly moves: string[] = [];
  transitionFails = false;
  /** What the supplier answers per account; missing = it does not answer. */
  readonly supplierReports = new Map<string, Supported<SupplierQuotaReport>>();
  readonly asked: string[] = [];
  readonly balances = new Map<string, Supported<SupplierBalanceReport>>();
  readonly askedForBalance: string[] = [];
  readonly jobs = new Map<string, (job: JobEnvelope<unknown>) => Promise<void>>();
  readonly schedules = new Map<string, number>();

  readonly clock = { now: () => new Date(this.now) };
  advance(ms: number): void {
    this.now = new Date(this.now.getTime() + ms);
  }

  /**
   * Set for an engine with one connection. The other areas then ask the database as the real ones
   * do: through the transaction they are given, else through the pool of the process.
   */
  pool: Pick<PrismaClient, '$queryRaw'> | null = null;
  private async ask(transaction?: unknown): Promise<void> {
    if (this.pool)
      await ((transaction as Prisma.TransactionClient) ?? this.pool).$queryRaw`SELECT 1`;
  }

  readonly audit = {
    record: async (entry: AuditEntry, options?: AuditWriteOptions) => {
      await this.ask(options?.transaction);
      if (this.auditFails) throw new Error('audit store is down');
      this.audits.push(entry);
    },
  };
  readonly jobRegistry = {
    register: (name: string, handler: (job: JobEnvelope<unknown>) => Promise<void>) =>
      void this.jobs.set(name, handler),
    enqueue: async () => undefined,
    schedule: (name: string, seconds: number) => void this.schedules.set(name, seconds),
  };
  readonly people: Partial<DirectoryPort> = {
    getUsers: async (ids) => {
      await this.ask();
      // Somebody who left has no entry.
      return ids
        .filter((id) => id !== 'gone')
        .map((id) => ({ id, name: `name of ${id}` })) as UserSummary[];
    },
  };
  readonly directory: Partial<SupplyDirectoryPort> = {
    capacityScopes: async (id) => {
      await this.ask();
      return this.accounts.get(id) ?? null;
    },
    overageFacts: async (ids, options) => {
      await this.ask(options?.transaction);
      return new Map(
        ids.flatMap((id) => {
          const facts = this.accounts.get(id)?.overage;
          return facts ? [[id, facts] as const] : [];
        }),
      );
    },
    agreement: async (id) => {
      await this.ask();
      const known = [...this.accounts.values()].some((a) => a.agreementId === id);
      return known ? ({ id } as never) : null;
    },
    quotaGroupExists: async (id) => {
      await this.ask();
      return (
        id.startsWith('grp') ||
        [...this.accounts.values()].some((a) => a.quotaGroupIds.includes(id))
      );
    },
    accountSummaries: async (ids) => {
      await this.ask();
      return [...this.accounts.values()]
        .filter(({ accountId }) => !ids || ids.includes(accountId))
        .map((scopes) => ({
          ...scopes,
          id: scopes.accountId,
          displayName: `name of ${scopes.accountId}`,
          supplierId: `sup_${scopes.agreementId}`,
          supplierName: `supplier of ${scopes.agreementId}`,
          state: this.stateOf(scopes.accountId),
          currentTermId: scopes.termEndsAt === null ? null : 'term',
          archivedAt: null,
        })) as never;
    },
    transition: async (accountId, to, cause, options) => {
      await this.ask(options?.transaction);
      if (this.transitionFails) throw new Error('inventory is down');
      const from = this.stateOf(accountId);
      if (from === to || (options?.expectedFrom && !options.expectedFrom.includes(from))) {
        return { changed: false, from };
      }
      this.states.set(accountId, to);
      this.moves.push(`${from}>${to} ${cause.kind}`);
      return { changed: true, from };
    },
  };
  stateOf(accountId: string): SupplyAccountState {
    return this.states.get(accountId) ?? 'ACTIVE';
  }
  readonly connection = {
    fetchQuota: async (accountId: string) => {
      await this.ask();
      this.asked.push(accountId);
      const report = this.supplierReports.get(accountId);
      if (!report) throw new Error('the usage endpoint is down');
      return report;
    },
    fetchBalance: async (accountId: string) => {
      await this.ask();
      this.askedForBalance.push(accountId);
      const report = this.balances.get(accountId);
      if (!report) throw new Error('the balance endpoint is down');
      return report;
    },
  };

  /** Returns the account ID. */
  account(over: Partial<CapacityScopes> = {}): string {
    const accountId = uid('acc');
    this.accounts.set(accountId, {
      accountId,
      agreementId: uid('agr'),
      quotaGroupIds: [],
      accountMaxConcurrency: null,
      groupMaxConcurrency: {},
      poolMaxConcurrency: {},
      termEndsAt: '2030-01-01T00:00:00.000Z',
      overage: null,
      ...over,
    });
    return accountId;
  }
  scopes(accountId: string): CapacityScopes {
    const found = this.accounts.get(accountId);
    if (!found) throw new Error(`no account ${accountId}`);
    return found;
  }
}

export const uid = (prefix: string): string => `${prefix}_${randomUUID()}`;

export interface Engine {
  app: NestFastifyApplication;
  db: PrismaClient;
  capacity: SupplyCapacityPort;
  sweep: () => ReturnType<CapacityReservationsService['sweepExpired']>;
}

/** Another process of the platform: its own connections and services on the same database. */
export async function startEngine(
  world: World,
  role: ProcessRole = 'worker',
  { singleConnection = false } = {},
): Promise<Engine> {
  const url = process.env.DATABASE_URL ?? '';
  if (!/\/muxai_test_[a-z0-9_]+(\?|$)/.test(url)) {
    throw new Error('capacity tests need DATABASE_URL to point at a muxai_test_* database');
  }
  const ports = [
    { provide: PrincipalResolver, useClass: HeaderResolver },
    { provide: AUDIT_PORT, useValue: world.audit },
    { provide: SUPPLY_DIRECTORY_PORT, useValue: world.directory },
    { provide: SUPPLY_CONNECTION_PORT, useValue: world.connection },
    { provide: DIRECTORY_PORT, useValue: world.people },
    // The store of economics, the real one.
    { provide: SUPPLY_BALANCE_PORT, useClass: SellerBalancesService },
  ];
  @Global()
  @Module({ providers: ports, exports: ports.map((p) => p.provide) })
  class PortsModule {}
  const builder = Test.createTestingModule({
    imports: [CommonModule, PortsModule, SupplyCapacityModule],
  })
    .overrideProvider(CLOCK)
    .useValue(world.clock)
    .overrideProvider(EVENT_BUS)
    .useValue({
      publish: (e: DomainEvent) => void world.events.push(e),
      subscribe: () => undefined,
    })
    .overrideProvider(JOB_REGISTRY)
    .useValue(world.jobRegistry)
    .overrideProvider(PROCESS_ROLE)
    .useValue(role);
  if (singleConnection) withSingleConnection(builder);
  const moduleRef = await builder.compile();
  const env = { ...loadEnv(), LOG_LEVEL: 'silent' as const };
  const { adapter, logger } = createHttpStack(env);
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await adapter.getInstance().ready();
  const reservations = app.get(CapacityReservationsService);
  const db = app.get(PrismaService).client;
  if (singleConnection) world.pool = db;
  return {
    app,
    db,
    capacity: app.get(CapacityService),
    sweep: () => reservations.sweepExpired(),
  };
}

/**
 * Emptying the tables below would leave billing with requests that wait for a split nobody has any
 * more, a state that no installation can reach. They are closed first, by the whole application.
 */
async function settleWithBilling(db: PrismaClient): Promise<void> {
  if ((await openOverflows(db)) === 0) return;
  const t = await startTestApp();
  try {
    const { userId } = await createUser(t, { isPlatformOperator: true });
    await closeLeftovers(t, userId);
  } finally {
    await t.app.close();
  }
}

export async function clear(db: PrismaClient): Promise<void> {
  // Attempts of end-to-end suites in the same database belong to the reservations removed below;
  // alone they would be differences, here and in every suite that runs afterwards.
  await db.gatewayAttempt.deleteMany({ where: { costBasis: 'FIXED_CAPACITY' } });
  await db.$executeRawUnsafe(`TRUNCATE supply_quota_buckets, supply_quota_windows,
    supply_quota_definitions, supply_capacity_scope_states, supply_capacity_reservation_holds,
    supply_usage_events, supply_capacity_reservations, supply_quota_snapshots,
    supply_reconciliations, supply_enforcement_holds, supply_overflow_usages,
    supply_overflow_caps, supply_overage_controls, supply_balance_thresholds CASCADE`);
}

/**
 * Every test starts from empty tables, and after every test the invariants of S05 §8 hold: as the
 * test left the data, and again after the sweeper closed what the test left open.
 */
export function useEngine(options: { singleConnection?: boolean } = {}): {
  world: World;
  engine: () => Engine;
} {
  const world = new World();
  let engine: Engine | undefined;
  const get = (): Engine => {
    if (!engine) throw new Error('the engine is not started');
    return engine;
  };
  beforeAll(async () => {
    engine = await startEngine(world, 'worker', options);
    await settleWithBilling(engine.db);
  });
  beforeEach(async () => {
    world.now = START;
    world.auditFails = false;
    world.transitionFails = false;
    for (const list of [
      world.audits,
      world.events,
      world.moves,
      world.asked,
      world.askedForBalance,
    ])
      list.length = 0;
    for (const map of [world.accounts, world.states, world.supplierReports, world.balances])
      map.clear();
    await clear(get().db);
  });
  afterEach(async () => {
    const left = await get().capacity.invariants();
    expect(left.filter((d) => d.invariant !== 5)).toEqual([]);
    world.advance(DAY);
    expect((await get().sweep()).failed).toBe(0);
    expect(await get().capacity.invariants()).toEqual([]);
  });
  afterAll(async () => {
    await engine?.app.close();
  });
  return { world, engine: get };
}

type DefinitionInput = Partial<Prisma.SupplyQuotaDefinitionUncheckedCreateInput> & {
  scopeId: string;
};

/** Default: 100 requests per fixed minute on an account. */
export function define(db: PrismaClient, over: DefinitionInput): Promise<SupplyQuotaDefinition> {
  const kind = over.windowKind ?? 'FIXED';
  return db.supplyQuotaDefinition.create({
    data: {
      scope: 'ACCOUNT',
      unit: 'REQUESTS',
      windowKind: kind,
      ...(kind === 'FIXED' ? { windowSeconds: 60, anchorAt: new Date(0) } : {}),
      allowance: 100n,
      createdAt: START,
      updatedAt: START,
      ...over,
    },
  });
}

export function request(
  accountId: string,
  over: Partial<CapacityReserveInput> & { estimate?: CapacityEstimate } = {},
): CapacityReserveInput {
  return {
    source: {
      routeId: 'route',
      providerId: 'provider',
      accountId,
      poolId: null,
      agreementId: null,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      costBasis: 'FIXED_CAPACITY',
    },
    requestId: uid('req'),
    attempt: 0,
    modelId: MODEL,
    workspaceId: 'ws',
    estimate: { requests: 1, inputTokens: 10, maxOutputTokens: 90 },
    holdForMs: 60_000,
    ...over,
  };
}

export function held(result: CapacityReserveResult): string {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`);
  return result.reservationId;
}

export function usage(over: Partial<NormalizedUsage> = {}): NormalizedUsage {
  return { ...emptyUsage('provider'), requests: 1, ...over };
}

export const success = (
  reservationId: string,
  used: NormalizedUsage | null = usage(),
): CapacitySettleInput => ({
  reservationId,
  reachedProvider: true,
  definitiveError: false,
  usage: used,
});

/** Reserve, dispatch and settle one request with this usage. */
export async function serve(
  capacity: SupplyCapacityPort,
  accountId: string,
  used: NormalizedUsage = usage(),
  over: Partial<CapacityReserveInput> = {},
): Promise<string> {
  const id = held(await capacity.reserve(request(accountId, over)));
  expect(await capacity.markDispatched(id)).toBe(true);
  await capacity.settle(success(id, used));
  return id;
}

export async function windowOf(
  capacity: SupplyCapacityPort,
  accountId: string,
  definitionId: string,
): Promise<QuotaWindowView> {
  const view = (await capacity.availability([accountId])).get(accountId);
  const window = view?.windows.find((w) => w.definitionId === definitionId);
  if (!window) throw new Error('no such window');
  return window;
}

export const inParallel = <T>(n: number, run: (i: number) => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: n }, (_, i) => run(i)));

export const admitted = (results: CapacityReserveResult[]): string[] =>
  results.flatMap((r) => (r.ok ? [r.reservationId] : []));
