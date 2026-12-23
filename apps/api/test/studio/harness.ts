// The real HTTP stack (cookies, CSRF, guards, filters) on PostgreSQL, with fakes for the ports
// Studio calls in other domains.
import { Writable } from 'node:stream';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { loadEnv, type Env } from '@muxai/config';
import {
  CSRF_HEADER,
  ENTITLEMENT_PORT,
  GATEWAY_CLIENT,
  SESSION_COOKIE,
  emptyUsage,
} from '@muxai/contracts';
import type {
  AllowanceInfo,
  CanonicalChatRequest,
  CanonicalStreamEvent,
  EntitlementPort,
  GatewayCallOptions,
  GatewayClient,
  ModelDescriptor,
  NanoUsd,
  Principal,
  StudioStreamEvent,
} from '@muxai/contracts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';
import { createUser, createWorkspaceWith, login, type TestApp } from '../identity/helpers.ts';

const model = (id: string, extra: Partial<ModelDescriptor['capabilities']> = {}): ModelDescriptor => ({
  id,
  displayName: id,
  capabilities: {
    streaming: true,
    tools: true,
    structuredOutput: true,
    vision: false,
    embeddings: false,
    image: false,
    audio: false,
    video: false,
    ...extra,
  },
  contextWindow: 32_000,
  maxOutputTokens: 8_192,
  prices: { input: 2_000_000_000n, cachedInput: 0n, cacheWrite: 0n, output: 8_000_000_000n },
  demo: true,
  media: null,
});

export interface GatewayCall {
  request: CanonicalChatRequest;
  principal: Principal;
  options: GatewayCallOptions;
}

type Script = (call: GatewayCall) => AsyncGenerator<CanonicalStreamEvent, void, undefined>;

const usage = { ...emptyUsage('provider'), inputTokens: 11, outputTokens: 7, requests: 1 };

export const answerWith = (...chunks: string[]): Script =>
  async function* () {
    yield { type: 'start', routeId: 'route_secret' };
    for (const text of chunks) yield { type: 'text_delta', text };
    yield { type: 'usage', usage, charged: 123_456n };
    yield { type: 'finish', reason: 'stop' };
  };

/** Sends one chunk and then waits until the caller aborts, like a slow model. */
export const stallAfter = (text: string): Script =>
  async function* ({ options }) {
    yield { type: 'start', routeId: 'route_secret' };
    yield { type: 'text_delta', text };
    await new Promise<void>((resolve) => {
      if (options.signal?.aborted) return resolve();
      options.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
  };

/** Like the orchestrator after a stop: settlement is reported once the caller has gone. */
export const stallThenSettle = (text: string, charged: bigint): Script =>
  async function* (call) {
    yield* stallAfter(text)(call);
    yield { type: 'usage', usage, charged };
  };

export const refuse = (error: Error): Script =>
  // eslint-disable-next-line require-yield
  async function* () {
    throw error;
  };

export class FakeGateway implements GatewayClient {
  calls: GatewayCall[] = [];
  estimates: { request: CanonicalChatRequest; funding: string }[] = [];
  models = [model('muxai-demo-small'), model('vision-model', { vision: true })];
  script: Script = answerWith('Hello ', 'world');

  reset(): void {
    this.calls = [];
    this.estimates = [];
    this.script = answerWith('Hello ', 'world');
  }
  chat(request: CanonicalChatRequest, principal: Principal, options: GatewayCallOptions) {
    const call = { request, principal, options };
    this.calls.push(call);
    return this.script(call);
  }
  async embed(): Promise<never> {
    throw new Error('not used');
  }
  async media(): Promise<never> {
    throw new Error('not used');
  }
  async estimateMedia(): Promise<never> {
    throw new Error('not used');
  }
  async listModels(): Promise<ModelDescriptor[]> {
    return this.models;
  }
  async estimate(request: CanonicalChatRequest, _principal: Principal, funding: string): Promise<NanoUsd> {
    this.estimates.push({ request, funding });
    return 65_536_000n;
  }
}

export class FakeEntitlements implements EntitlementPort {
  allowance: AllowanceInfo | null = null;
  async authorize(): Promise<never> {
    throw new Error('not used');
  }
  async settle(): Promise<never> {
    throw new Error('not used');
  }
  async release(): Promise<void> {}
  async getAllowance(): Promise<AllowanceInfo | null> {
    return this.allowance;
  }
}

export interface Harness extends TestApp {
  gateway: FakeGateway;
  entitlements: FakeEntitlements;
}

export async function startStudio(): Promise<Harness> {
  const env: Env = { ...loadEnv(), LOG_LEVEL: 'info' };
  if (!/\/muxai_test_\w+/.test(env.DATABASE_URL)) {
    throw new Error('studio tests need DATABASE_URL to point at a muxai_test_<name> database');
  }
  const gateway = new FakeGateway();
  const entitlements = new FakeEntitlements();
  const chunks: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(GATEWAY_CLIENT)
    .useValue(gateway)
    .overrideProvider(ENTITLEMENT_PORT)
    .useValue(entitlements)
    .compile();
  const { adapter, logger } = createHttpStack(env, sink);
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await adapter.getInstance().ready();
  return {
    app,
    env,
    logs: () => chunks.join(''),
    db: app.get(PrismaService).client,
    identity: app.get(IdentityProvisioningService),
    clock: undefined as never,
    routes: [],
    gateway,
    entitlements,
  };
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface User {
  userId: string;
  workspaceId: string;
  cookie: string;
  csrf: string;
  call(method: Method, url: string, payload?: object): ReturnType<NestFastifyApplication['inject']>;
  upload(conversationId: string, name: string, body: Buffer): ReturnType<NestFastifyApplication['inject']>;
}

/** A signed-in member; pass a workspace id to join an existing workspace. */
export async function signIn(t: Harness, workspaceId?: string): Promise<User> {
  const actor = await createUser(t);
  let workspace = workspaceId;
  if (workspace) await t.identity.ensureMembership({ workspaceId: workspace, userId: actor.userId, role: 'MEMBER' });
  else workspace = await createWorkspaceWith(t, actor, 'ADMIN');
  const session = await login(t, actor);
  const headers = { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken };
  const cookies = { [SESSION_COOKIE]: session.token };
  return {
    userId: actor.userId,
    workspaceId: workspace,
    cookie: `${SESSION_COOKIE}=${session.token}`,
    csrf: session.me.csrfToken,
    call: (method, url, payload) =>
      t.app.inject({ method, url, headers, cookies, ...(payload ? { payload } : {}) }),
    upload: (conversationId, name, body) => {
      const boundary = 'studio-test-boundary';
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`,
        ),
        body,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return t.app.inject({
        method: 'POST',
        url: `/api/studio/conversations/${conversationId}/attachments`,
        headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        cookies,
        payload,
      });
    },
  };
}

export function events(body: string): StudioStreamEvent[] {
  return body
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as StudioStreamEvent);
}

export async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A minimal valid one-page PDF; without `text` it has no text layer, like a scan. */
export function pdf(text: string | null): Buffer {
  const content = text === null ? '0 0 100 100 re f' : `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
