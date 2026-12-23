// Studio on the REAL GatewayClient, orchestrator and local demo provider; only the billing port
// is a fake (subscription entitlements belong to the billing domain).
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, type Env } from '@muxai/config';
import { BILLING_PORT, CSRF_HEADER, SESSION_COOKIE, type ConversationDetailDto } from '@muxai/contracts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';
import { createUser, createWorkspaceWith, login, type TestApp } from '../identity/helpers.ts';
import { FakeSubscriptionBilling } from './fake-billing.ts';
import { events } from './harness.ts';

const billing = new FakeSubscriptionBilling();
let t: TestApp;

beforeAll(async () => {
  const env: Env = { ...loadEnv(), LOG_LEVEL: 'error' };
  if (!/\/muxai_test_\w+/.test(env.DATABASE_URL)) throw new Error('needs a muxai_test_<name> database');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(BILLING_PORT)
    .useValue(billing)
    .compile();
  const { adapter, logger } = createHttpStack(env);
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await adapter.getInstance().ready();
  t = {
    app,
    env,
    db: app.get(PrismaService).client,
    identity: app.get(IdentityProvisioningService),
    logs: () => '',
    clock: undefined as never,
  };
});
afterAll(async () => {
  await t.app.close();
});

describe('studio through the real gateway and demo provider', () => {
  it('streams a labelled demo answer and settles it once on subscription funding', async () => {
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
      t.app.inject({
        method,
        url,
        cookies: { [SESSION_COOKIE]: session.token },
        headers: { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken },
        ...(payload ? { payload } : {}),
      });

    const created = await call('POST', '/api/studio/conversations', { model: 'muxai-demo-small' });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ data: { id: string } }>().data.id;
    const res = await call('POST', `/api/studio/conversations/${id}/messages`, { text: 'ping the demo' });
    expect(res.statusCode).toBe(200);
    const stream = events(res.body);
    expect(stream[0]).toMatchObject({ type: 'started', demo: true });
    expect(stream.at(-1)).toMatchObject({ type: 'finish', status: 'COMPLETE' });

    const detail = (await call('GET', `/api/studio/conversations/${id}`)).json<{ data: ConversationDetailDto }>().data;
    expect(detail.messages[1]).toMatchObject({ status: 'COMPLETE', demo: true });
    expect(detail.messages[1]!.text).toContain('demo response');
    expect(detail.messages[1]!.usage!.outputTokens).toBeGreaterThan(0);
    expect(billing.authorized.map((a) => [a.funding, a.surface])).toEqual([['subscription', 'studio_chat']]);
    expect(billing.settled).toHaveLength(1);
  });

  it('turns a billing refusal into the reason the UI shows', async () => {
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    billing.exhaustedUntil = '2027-01-01T00:00:00.000Z';
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/studio/temporary/messages',
      cookies: { [SESSION_COOKIE]: session.token },
      headers: { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken },
      payload: { model: 'muxai-demo-small', messages: [{ role: 'user', text: 'hi' }] },
    });
    billing.exhaustedUntil = null;
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({
      error: { details: { billingCode: 'ALLOWANCE_EXHAUSTED', resetAt: '2027-01-01T00:00:00.000Z' } },
    });
  });
});
