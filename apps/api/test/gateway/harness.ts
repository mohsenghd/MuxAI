// In-process app with the real gateway domain and PostgreSQL, and in-memory fakes for the ports
// and the principal resolver other domains own.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Global, Module, type Type } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Redis } from 'ioredis';
import { envSchema, findRepoRoot, loadDotEnv, loadEnv, type Env } from '@muxai/config';
import {
  ACCESS_PORT,
  AUDIT_PORT,
  BILLING_PORT,
  BillingError,
  CLOCK,
  DIRECTORY_PORT,
  ENTITLEMENT_PORT,
  EVENT_BUS,
  JOB_REGISTRY,
  PRICING_PORT,
} from '@muxai/contracts';
import type {
  AccessPort,
  AllowanceInfo,
  ApiKeyPrincipal,
  Authorization,
  AuditEntry,
  AuditWriteOptions,
  AuthorizeInput,
  BillingPort,
  DirectoryPort,
  DomainEvent,
  JobRegistry,
  PricingPort,
  SessionPrincipal,
  SettleInput,
  Settlement,
  UnitPrices,
  WorkspaceCredit,
} from '@muxai/contracts';
import { DEMO_MODELS, SYNTHETIC_MODELS } from '@muxai/gateway';
import { PrincipalResolver } from '../../src/common/auth/principal-resolver.ts';
import { CommonModule } from '../../src/common/common.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ENV, REDIS } from '../../src/common/tokens.ts';
import { GatewayDomainModule } from '../../src/domains/gateway/gateway.module.ts';

// These suites truncate gateway tables: never let them near a database that is not a test one.
const requestedPrefix = process.env.REDIS_KEY_PREFIX;
loadDotEnv();
if (!/\/muxai_test_[a-z0-9_]+(\?|$)/.test(process.env.DATABASE_URL ?? '')) {
  process.env.DATABASE_URL = (process.env.DATABASE_URL ?? '').replace(
    /\/[^/?]+(\?.*)?$/,
    '/muxai_test_nova$1',
  );
}
// The application's own prefix: from .env, or the default of the environment schema.
const DEV_REDIS_PREFIX =
  /^REDIS_KEY_PREFIX=["']?([^"'\r\n]*)/m.exec(
    readFileSync(join(findRepoRoot(), '.env'), 'utf8'),
  )?.[1] ?? envSchema.shape.REDIS_KEY_PREFIX.parse(undefined);
// Without a prefix from the command line the suites use their own.
if (requestedPrefix === undefined) {
  process.env.REDIS_KEY_PREFIX = 'nova:';
}

export const API_KEY = 'mux_test_key';
export const keyPrincipal: ApiKeyPrincipal = {
  kind: 'api_key',
  apiKeyId: 'key_1',
  workspaceId: 'ws_1',
  ownerUserId: 'user_1',
};
export const sessionPrincipal: SessionPrincipal = {
  kind: 'session',
  userId: 'user_1',
  sessionId: 's_1',
  workspaceId: 'ws_1',
  role: 'MEMBER',
  isPlatformOperator: false,
  workspaceIsReseller: false,
};

export const adminPrincipal: SessionPrincipal = { ...sessionPrincipal, role: 'ADMIN' };
export const otherAdmin: SessionPrincipal = {
  ...adminPrincipal,
  userId: 'user_9',
  workspaceId: 'ws_2',
};
export const operatorPrincipal: SessionPrincipal = {
  ...sessionPrincipal,
  userId: 'operator',
  workspaceId: '',
  isPlatformOperator: true,
};
const SESSIONS: Record<string, SessionPrincipal> = {
  'session=ok': sessionPrincipal,
  'session=admin': adminPrincipal,
  'session=other': otherAdmin,
  'session=operator': operatorPrincipal,
};
/** `Bearer <API_KEY>_<suffix>` is a second key of the same owner. */
const keyFor = (authorization: unknown): ApiKeyPrincipal | null => {
  if (authorization === `Bearer ${API_KEY}`) return keyPrincipal;
  const suffix = String(authorization).split(`Bearer ${API_KEY}_`)[1];
  return suffix ? { ...keyPrincipal, apiKeyId: `key_${suffix}` } : null;
};

export class Fakes {
  /** null = real time. */
  now: Date | null = null;
  readonly audits: AuditEntry[] = [];
  /** One element per attempted entry. */
  readonly auditTransactions: unknown[] = [];
  readonly events: DomainEvent[] = [];
  auditFails = false;
  allowance: AllowanceInfo | null = null;
  allowanceError: Error | null = null;

  readonly clock = { now: () => this.now ?? new Date() };
  readonly audit = {
    record: async (entry: AuditEntry, options?: AuditWriteOptions) => {
      this.auditTransactions.push(options?.transaction);
      if (this.auditFails) throw new Error('audit store is down');
      this.audits.push(entry);
    },
  };
  readonly bus = {
    publish: (event: DomainEvent) => void this.events.push(event),
    subscribe: (type: string, handler: (event: never) => unknown) =>
      void this.subscribers.push({ type, handler }),
  };
  readonly subscribers: { type: string; handler: (event: never) => unknown }[] = [];
  async deliver(event: DomainEvent): Promise<void> {
    for (const { type, handler } of this.subscribers)
      if (type === event.type) await handler(event as never);
  }
  readonly enqueued: string[] = [];
  readonly jobs: JobRegistry = {
    register: () => undefined,
    schedule: () => undefined,
    enqueue: async (name) => void this.enqueued.push(name),
  };
  inactiveMembers = new Set<string>();
  inactiveKeys = new Set<string>();
  readonly entitlements = {
    getAllowance: async () => {
      if (this.allowanceError) throw this.allowanceError;
      return this.allowance;
    },
  };
  readonly directory: Partial<DirectoryPort> = {
    getWorkspace: async (id) =>
      id.startsWith('ws_')
        ? {
            id,
            name: id,
            type: 'ORGANIZATION',
            status: 'ACTIVE',
            isReseller: false,
            resellerWorkspaceId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
          }
        : null,
    getUsers: async (ids) => ids.map((id) => ({ id, email: `${id}@example.test`, name: id })),
    isActiveMember: async (_workspaceId, userId) => !this.inactiveMembers.has(userId),
    isApiKeyActive: async (_workspaceId, apiKeyId) => !this.inactiveKeys.has(apiKeyId),
    listMembers: async () => [
      {
        id: 'user_1',
        email: 'user_1@example.test',
        name: 'user_1',
        role: 'MEMBER',
        status: 'ACTIVE',
      },
    ],
    getApiKeyNames: async (_workspaceId, ids) =>
      new Map(ids.filter((id) => id.startsWith('key_')).map((id) => [id, `name of ${id}`])),
  };
}

export class FakeBilling implements BillingPort {
  authorized: AuthorizeInput[] = [];
  settled: SettleInput[] = [];
  released: { reservationId: string; reason: string }[] = [];
  refuseWith: BillingError | null = null;
  maxLandedUnitCosts: UnitPrices | null = null;
  /** Number of settle calls that fail before one succeeds. */
  settleFailures = 0;

  reset(): void {
    this.authorized = [];
    this.settled = [];
    this.released = [];
    this.refuseWith = null;
    this.maxLandedUnitCosts = null;
    this.settleFailures = 0;
  }
  async authorize(input: AuthorizeInput): Promise<Authorization> {
    if (this.refuseWith) throw this.refuseWith;
    this.authorized.push(input);
    return {
      reservationId: `res_${input.requestId}`,
      reserved: 1_000n,
      priceVersionId: 'price_1',
      unitPrices: { input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 1n },
      maxLandedUnitCosts: this.maxLandedUnitCosts,
    };
  }
  async settle(input: SettleInput): Promise<Settlement> {
    if (this.settleFailures > 0) {
      this.settleFailures -= 1;
      throw new Error('connection lost');
    }
    this.settled.push(input);
    return { charged: 1n, released: 999n, usageRecordId: 'u', reconciliation: 'none' };
  }
  async release(reservationId: string, reason: string): Promise<void> {
    this.released.push({ reservationId, reason });
  }
  async estimateCost(): Promise<bigint> {
    return 42n;
  }
  async getWorkspaceCredit(): Promise<Map<string, WorkspaceCredit>> {
    return new Map();
  }
  async closeWallet(): Promise<WorkspaceCredit> {
    return { available: 0n, reserved: 0n };
  }
}

class FakeAccess implements AccessPort {
  allowedModels: string[] | null = null;
  async getModelAccess(): Promise<{ allowedModels: string[] | null }> {
    return { allowedModels: this.allowedModels };
  }
}

class FakePricing implements PricingPort {
  unpriced = new Set<string>();
  async getCustomerPrices(
    _principal: unknown,
    modelIds: string[],
  ): Promise<Map<string, UnitPrices>> {
    return new Map(
      [...DEMO_MODELS, ...SYNTHETIC_MODELS]
        .filter((m) => modelIds.includes(m.id) && !this.unpriced.has(m.id))
        .map((m) => [m.id, m.suggestedPrices]),
    );
  }
}

class FakeResolver extends PrincipalResolver {
  async resolveSession(request: {
    headers: Record<string, unknown>;
  }): Promise<SessionPrincipal | null> {
    return SESSIONS[String(request.headers.cookie)] ?? null;
  }
  async resolveApiKey(request: {
    headers: Record<string, unknown>;
  }): Promise<ApiKeyPrincipal | null> {
    const { headers } = request;
    return keyFor(
      headers.authorization ??
        `Bearer ${String(headers['x-api-key'] ?? headers['x-goog-api-key'])}`,
    );
  }
}

export interface Harness {
  app: NestFastifyApplication;
  prisma: PrismaService['client'];
  billing: FakeBilling;
  access: FakeAccess;
  pricing: FakePricing;
  fakes: Fakes;
  resetRedis(): Promise<void>;
  chat(
    body: Record<string, unknown>,
    headers?: Record<string, string>,
  ): ReturnType<NestFastifyApplication['inject']>;
}

export async function startHarness(
  options: {
    mode?: Env['MUXAI_MODE'];
    keepData?: boolean;
    env?: Partial<Env>;
    /** Further modules, for example the supply areas. */
    imports?: Type[];
  } = {},
): Promise<Harness> {
  const billing = new FakeBilling();
  const access = new FakeAccess();
  const pricing = new FakePricing();
  const fakes = new Fakes();

  @Global()
  @Module({
    providers: [
      { provide: BILLING_PORT, useValue: billing },
      { provide: ACCESS_PORT, useValue: access },
      { provide: PRICING_PORT, useValue: pricing },
      { provide: PrincipalResolver, useClass: FakeResolver },
      { provide: ENTITLEMENT_PORT, useValue: fakes.entitlements },
      { provide: DIRECTORY_PORT, useValue: fakes.directory },
      { provide: AUDIT_PORT, useValue: fakes.audit },
    ],
    exports: [
      BILLING_PORT,
      ACCESS_PORT,
      PRICING_PORT,
      PrincipalResolver,
      ENTITLEMENT_PORT,
      DIRECTORY_PORT,
      AUDIT_PORT,
    ],
  })
  class FakePortsModule {}

  const env: Env = { ...loadEnv(), ...options.env, MUXAI_MODE: options.mode ?? 'demo' };
  const moduleRef = await Test.createTestingModule({
    imports: [CommonModule, FakePortsModule, GatewayDomainModule, ...(options.imports ?? [])],
  })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(JOB_REGISTRY)
    .useValue(fakes.jobs)
    .overrideProvider(CLOCK)
    .useValue(fakes.clock)
    .overrideProvider(EVENT_BUS)
    .useValue(fakes.bus)
    .compile();
  const prisma = moduleRef.get(PrismaService).client;
  if (!options.keepData) {
    await prisma.$executeRawUnsafe(
      'TRUNCATE gateway_attempts, gateway_requests, route_cost_versions, provider_routes, ai_models, provider_credit_entries, provider_health_checks, gateway_batch_items, gateway_batches, gateway_providers, gateway_rate_limit_rules, gateway_routing_settings',
    );
  }
  const redis = moduleRef.get<Redis>(REDIS);
  const resetRedis = async (): Promise<void> => {
    // SCAN does not add the client's key prefix, DEL does.
    const prefix = env.REDIS_KEY_PREFIX;
    if (!prefix || prefix === DEV_REDIS_PREFIX) {
      throw new Error('gateway tests need a REDIS_KEY_PREFIX of their own; they clear its keys');
    }
    const keys = await redis.keys(`${prefix}gw:*`);
    if (keys.length > 0) await redis.del(...keys.map((key) => key.slice(prefix.length)));
  };
  await resetRedis();
  const { adapter, logger } = createHttpStack({ ...env, LOG_LEVEL: 'silent' });
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return {
    app,
    prisma,
    billing,
    access,
    pricing,
    fakes,
    resetRedis,
    chat: (body, headers = {}) =>
      app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${API_KEY}`, ...headers },
        payload: {
          model: 'muxai-demo-large',
          messages: [{ role: 'user', content: 'Hello' }],
          ...body,
        },
      }),
  };
}

export function sseFrames(payload: string): string[] {
  return payload
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => frame.replace(/^data: /, ''));
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
