// Studio end to end with NO fakes: real gateway and demo provider, real billing (seat, allowance,
// settlement, wallet) on PostgreSQL.
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, type Env } from '@muxai/config';
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  type CompareEstimateDto,
  type ConversationDetailDto,
  type StudioContextDto,
  type WalletDto,
} from '@muxai/contracts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { WalletReportsService } from '../../src/domains/billing/reports/wallet-reports.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';
import { createUser, createWorkspaceWith, login, type TestApp } from '../identity/helpers.ts';
import { events } from './harness.ts';
import { principalOf, setUpBilling, type Billing } from './subscription.ts';

const MODEL = 'muxai-demo-small';
const PORT = 4132;
let t: TestApp;
let billing: Billing;

beforeAll(async () => {
  const env: Env = { ...loadEnv(), LOG_LEVEL: 'error' };
  if (!/\/muxai_test_\w+/.test(env.DATABASE_URL)) throw new Error('needs a muxai_test_<name> database');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const { adapter, logger } = createHttpStack(env);
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.listen(PORT, '127.0.0.1');
  t = {
    app,
    env,
    db: app.get(PrismaService).client,
    identity: app.get(IdentityProvisioningService),
    logs: () => '',
    clock: undefined as never,
    routes: [],
  };
  billing = await setUpBilling(app);
});
afterAll(async () => {
  await t.app.close();
});

async function member(workspaceId?: string) {
  const actor = await createUser(t);
  let workspace = workspaceId;
  if (workspace) await t.identity.ensureMembership({ workspaceId: workspace, userId: actor.userId, role: 'MEMBER' });
  else workspace = await createWorkspaceWith(t, actor);
  const session = await login(t, actor);
  const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
    t.app.inject({
      method,
      url: `/api/studio${url}`,
      cookies: { [SESSION_COOKIE]: session.token },
      headers: { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken },
      ...(payload ? { payload } : {}),
    });
  const newChat = async (model = MODEL): Promise<string> =>
    (await call('POST', '/conversations', { model })).json<{ data: { id: string } }>().data.id;
  const detail = async (id: string) =>
    (await call('GET', `/conversations/${id}`)).json<{ data: ConversationDetailDto }>().data;
  const context = async () => (await call('GET', '/context')).json<{ data: StudioContextDto }>().data;
  const upload = async (name: string, body: Buffer, visibility = 'PRIVATE') => {
    const boundary = 'studio-test-boundary';
    const head = `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`;
    return t.app.inject({
      method: 'POST',
      url: `/api/studio/documents?visibility=${visibility}`,
      cookies: { [SESSION_COOKIE]: session.token },
      headers: {
        origin: t.env.WEB_ORIGIN,
        [CSRF_HEADER]: session.me.csrfToken,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: Buffer.concat([Buffer.from(head), body, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    });
  };
  const remove = (url: string) =>
    t.app.inject({
      method: 'DELETE',
      url: `/api/studio${url}`,
      cookies: { [SESSION_COOKIE]: session.token },
      headers: { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken },
    });
  return { upload, remove, userId: actor.userId, workspaceId: workspace, session, call, newChat, detail, context };
}

const wallet = (userId: string, workspaceId: string): Promise<WalletDto> =>
  t.app.get(WalletReportsService, { strict: false }).wallet(principalOf(userId, workspaceId));

describe('studio on a real subscription', () => {
  it('spends the seat allowance, never the wallet, and refuses when it is used up', async () => {
    const owner = await member();
    const admin = principalOf(owner.userId, owner.workspaceId);
    await billing.fundWallet(admin, '5000000');
    // Room for one long answer (about 0.0033 USD is reserved per request) but not for two.
    await billing.subscribe(admin, owner.userId, { allowancePerSeat: '0.005000000', allowedModels: [MODEL] });
    const walletBefore = await wallet(owner.userId, owner.workspaceId);
    expect(walletBefore.available).not.toBe('0.000000000');

    const before = await owner.context();
    expect(before.allowance).toMatchObject({ remaining: '0.005000000', consumed: '0.000000000' });
    expect(before.models.map((m) => m.id)).toEqual([MODEL]);

    const estimate = await owner.call('POST', '/playground/estimate', { model: MODEL, prompt: 'hi' });
    expect(estimate.statusCode).toBe(200);
    expect(estimate.json<{ data: { maxCost: string } }>().data.maxCost).not.toBe('0.000000000');

    const id = await owner.newChat();
    const res = await owner.call('POST', `/conversations/${id}/messages`, { text: '[[demo:tokens=3500]] long' });
    expect(res.statusCode).toBe(200);
    expect(events(res.body).at(-1)).toMatchObject({ type: 'finish', status: 'COMPLETE' });
    const answer = (await owner.detail(id)).messages[1]!;
    expect(answer).toMatchObject({ status: 'COMPLETE', demo: true });
    const charged = BigInt(answer.charged!.replace('.', ''));
    expect(charged).toBeGreaterThan(0n);

    const after = (await owner.context()).allowance!;
    expect(after.consumed).toBe(answer.charged);
    expect(after.reserved).toBe('0.000000000');
    expect(BigInt(after.remaining.replace('.', ''))).toBe(5_000_000n - charged);

    const refused = await owner.call('POST', `/conversations/${id}/messages`, { text: 'again' });
    expect(refused.statusCode).toBe(402);
    expect(refused.json()).toMatchObject({
      error: { code: 'ALLOWANCE_EXHAUSTED', details: { billingCode: 'ALLOWANCE_EXHAUSTED', resetAt: after.resetAt } },
    });
    expect((await owner.detail(id)).messages).toHaveLength(2);

    expect(await wallet(owner.userId, owner.workspaceId)).toMatchObject({
      available: walletBefore.available,
      reserved: walletBefore.reserved,
    });
    const usage = await t.db.usageRecord.findMany({ where: { workspaceId: owner.workspaceId } });
    expect(usage.map((u) => u.funding)).toEqual(['SUBSCRIPTION']);

    // A colleague without a seat is refused, although the workspace wallet has credit.
    const seatless = await member(owner.workspaceId);
    expect(await seatless.context()).toMatchObject({ allowance: null, allowanceUnavailable: 'NO_ACTIVE_SUBSCRIPTION' });
    const chat = await seatless.newChat();
    const denied = await seatless.call('POST', `/conversations/${chat}/messages`, { text: 'hello' });
    expect(denied.statusCode).toBe(402);
    expect(denied.json()).toMatchObject({ error: { details: { billingCode: 'NO_ACTIVE_SUBSCRIPTION' } } });
    expect(await wallet(owner.userId, owner.workspaceId)).toMatchObject({ available: walletBefore.available });

    expect(await t.app.get(ReconciliationService, { strict: false }).findDifferences()).toEqual([]);
  });

  it('charges a stopped answer and keeps the amount on the stored message', async () => {
    const owner = await member();
    await billing.subscribe(principalOf(owner.userId, owner.workspaceId), owner.userId);
    const id = await owner.newChat();
    const session = owner.session;

    const stop = new AbortController();
    const res = await fetch(`http://127.0.0.1:${PORT}/api/studio/conversations/${id}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE}=${session.token}`,
        origin: t.env.WEB_ORIGIN,
        [CSRF_HEADER]: session.me.csrfToken,
      },
      body: JSON.stringify({ text: '[[demo:stall]] stop me' }),
      signal: stop.signal,
    });
    const reader = res.body!.getReader();
    let seen = '';
    while (!seen.includes('"delta"') && !seen.includes('text_delta')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`stream ended early: ${seen}`);
      seen += new TextDecoder().decode(chunk.value);
    }
    stop.abort();

    await expect
      .poll(async () => (await owner.detail(id)).messages[1]?.status, { timeout: 5_000 })
      .toBe('PARTIAL');
    const answer = (await owner.detail(id)).messages[1]!;
    expect(BigInt(answer.charged!.replace('.', ''))).toBeGreaterThan(0n);
    expect((await owner.context()).allowance).toMatchObject({ consumed: answer.charged, reserved: '0.000000000' });
  });

  it('refuses a model outside the plan', async () => {
    const owner = await member();
    await billing.subscribe(principalOf(owner.userId, owner.workspaceId), owner.userId, { allowedModels: [MODEL] });
    const id = await owner.newChat('muxai-demo-large');
    const res = await owner.call('POST', `/conversations/${id}/messages`, { text: 'hello' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { details: { billingCode: 'MODEL_NOT_IN_PLAN' } } });
  });
});

describe('comparison on a real subscription', () => {
  it('estimates each model, reports a refusal per model, and reserves and charges each column', async () => {
    const owner = await member();
    await billing.subscribe(principalOf(owner.userId, owner.workspaceId), owner.userId, { allowedModels: [MODEL] });

    const estimate = await owner.call('POST', '/compare/estimate', {
      models: [MODEL, 'muxai-demo-large'],
      prompt: 'hi',
      maxOutputTokens: 100,
    });
    expect(estimate.statusCode).toBe(200);
    const { models, total } = estimate.json<{ data: CompareEstimateDto }>().data;
    expect(models).toEqual([
      { model: MODEL, maxCost: total, errorCode: null },
      { model: 'muxai-demo-large', maxCost: null, errorCode: 'MODEL_NOT_IN_PLAN' },
    ]);

    const [first, second] = await Promise.all(
      ['one', 'two'].map((prompt) => owner.call('POST', '/compare/run', { model: MODEL, prompt })),
    );
    let charged = 0n;
    for (const res of [first!, second!]) {
      expect(res.statusCode).toBe(200);
      const usage = events(res.body).find((e) => e.type === 'usage') as { charged: string };
      charged += BigInt(usage.charged.replace('.', ''));
    }
    expect((await owner.context()).allowance).toMatchObject({ reserved: '0.000000000' });
    expect(BigInt((await owner.context()).allowance!.consumed.replace('.', ''))).toBe(charged);
    const records = await t.db.usageRecord.findMany({ where: { workspaceId: owner.workspaceId } });
    expect(records).toHaveLength(2);
    expect(new Set(records.map((r) => r.requestId)).size).toBe(2);

    expect((await owner.call('POST', '/compare/estimate', { models: ['a', 'b', 'c', 'd'], prompt: 'x' })).statusCode).toBe(400);
  });
});
