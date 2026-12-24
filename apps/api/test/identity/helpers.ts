// Boots the real HTTP stack in process against the private test database.
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Type } from '@nestjs/common';
import { loadEnv, type Env } from '@muxai/config';
import { CLOCK, CSRF_HEADER, PROVIDER_CREDENTIAL_PORT, SESSION_COOKIE, type Clock, type MeResponse, type WorkspaceRole } from '@muxai/contracts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ENV, PROCESS_ROLE, type ProcessRole } from '../../src/common/tokens.ts';
import { withSingleConnection } from '../single-connection.ts';
import { IdentityService as SupplyIdentityService } from '../../src/domains/supply/inventory/identity.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';

export class TestClock implements Clock {
  private offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advance(ms: number): void {
    this.offsetMs += ms;
  }
  reset(): void {
    this.offsetMs = 0;
  }
}

export interface TestApp {
  app: NestFastifyApplication;
  clock: TestClock;
  env: Env;
  /** Every route Fastify registered, as `METHOD /path/:param`. */
  routes: string[];
  /** The routes that have answered a request with success, in the same form. */
  served?: Set<string>;
  /** Every log line written so far. */
  logs: () => string;
  db: PrismaService['client'];
  identity: IdentityProvisioningService;
}

export async function startTestApp(
  options: { controllers?: Type[]; env?: Partial<Env>; role?: ProcessRole; singleConnection?: boolean } = {},
): Promise<TestApp> {
  const env: Env = { ...loadEnv(), LOG_LEVEL: 'info', ...options.env };
  if (!/\/muxai_test_\w+/.test(env.DATABASE_URL)) {
    throw new Error('identity tests need DATABASE_URL to point at a muxai_test_<name> database');
  }
  const clock = new TestClock();
  const chunks: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  const builder = Test.createTestingModule({ imports: [AppModule], controllers: options.controllers ?? [] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(PROCESS_ROLE)
    .useValue(options.role ?? 'api')
    .overrideProvider(CLOCK)
    .useValue(clock);
  if (options.singleConnection) withSingleConnection(builder);
  const moduleRef = await builder.compile();
  const { adapter, logger } = createHttpStack(env, sink);
  const routes: string[] = [];
  adapter.getInstance().addHook('onRoute', ({ method, url }) => {
    for (const m of [method].flat()) routes.push(`${m} ${url}`);
  });
  const served = new Set<string>();
  adapter.getInstance().addHook('onResponse', (request, reply, done) => {
    if (reply.statusCode < 400) served.add(`${request.method} ${request.routeOptions.url ?? ''}`);
    done();
  });
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await adapter.getInstance().ready();
  standInForProviderCredentials(app);
  return {
    app,
    clock,
    env,
    routes,
    served,
    logs: () => chunks.join(''),
    db: app.get(PrismaService).client,
    identity: app.get(IdentityProvisioningService),
  };
}

/** Only while the gateway does not provide the port (contracts 0.3.9). Goes when it does. */
function standInForProviderCredentials(app: NestFastifyApplication): void {
  try {
    app.get(PROVIDER_CREDENTIAL_PORT, { strict: false });
  } catch {
    const none = { credentialInProviders: () => Promise.resolve(false) };
    Object.assign(app.get(SupplyIdentityService), { providerCredentials: () => none });
  }
}

export interface Actor {
  userId: string;
  email: string;
  password: string;
}

export function uniqueEmail(label = 'user'): string {
  return `${label}-${randomUUID()}@example.test`;
}

export async function createUser(t: TestApp, extra: { isPlatformOperator?: boolean } = {}): Promise<Actor> {
  const email = uniqueEmail();
  const password = `pw-${randomUUID()}`;
  const user = await t.identity.ensureUser({ email, password, name: 'Test User', ...extra });
  return { userId: user.id, email, password };
}

export async function createWorkspaceWith(t: TestApp, actor: Actor, role: WorkspaceRole = 'ADMIN'): Promise<string> {
  const workspace = await t.identity.ensureWorkspace({ name: `ws ${randomUUID().slice(0, 8)}` });
  await t.identity.ensureMembership({ workspaceId: workspace.id, userId: actor.userId, role });
  return workspace.id;
}

export class SessionClient {
  /** One address per client, so repeated runs do not add up in the per-IP limits. */
  private readonly remoteAddress = randomIp();

  constructor(
    private readonly t: TestApp,
    readonly token: string,
    readonly me: MeResponse,
  ) {}

  request(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = {}) {
    return this.t.app.inject({
      method,
      url,
      remoteAddress: this.remoteAddress,
      cookies: { [SESSION_COOKIE]: this.token },
      headers: { origin: this.t.env.WEB_ORIGIN, [CSRF_HEADER]: this.me.csrfToken, ...headers },
      ...(payload ? { payload } : {}),
    });
  }
}

export function postLogin(t: TestApp, email: string, password: string, remoteAddress = randomIp()) {
  return t.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress,
    headers: { origin: t.env.WEB_ORIGIN },
    payload: { email, password },
  });
}

export async function login(t: TestApp, actor: Actor): Promise<SessionClient> {
  const res = await postLogin(t, actor.email, actor.password);
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE);
  if (!cookie) throw new Error('no session cookie');
  return new SessionClient(t, cookie.value, res.json<{ data: MeResponse }>().data);
}

/** Unauthenticated POST from the web origin. */
export function publicPost(t: TestApp, url: string, payload: object, remoteAddress = randomIp()) {
  return t.app.inject({ method: 'POST', url, remoteAddress, headers: { origin: t.env.WEB_ORIGIN }, payload });
}

/** The one-time token in the fragment of an invitation or reset link. */
export function tokenOf(link: string | null): string {
  if (link === null) throw new Error('the link was mailed, not returned');
  const token = new URL(link).hash.replace('#token=', '');
  if (!token) throw new Error('no token in link');
  return token;
}

export async function addMember(t: TestApp, workspaceId: string, role: WorkspaceRole = 'MEMBER'): Promise<Actor> {
  const actor = await createUser(t);
  await t.identity.ensureMembership({ workspaceId, userId: actor.userId, role });
  return actor;
}

/** A fresh source network per call, so suites do not share the per-IP counter. */
export function randomIp(): string {
  const part = () => Math.floor(Math.random() * 65_536).toString(16);
  return `fd${part().slice(0, 2).padStart(2, '0')}:${part()}:${part()}:${part()}::1`;
}

/** What an authenticator app does with the text shown to the user. */
export function decode32(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...text].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}
