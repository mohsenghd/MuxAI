// Security headers on every kind of response, JSON depth, and limiters without Redis.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_JSON_DEPTH } from '../../src/common/http/configure-app.ts';
import { ATTEMPT_POLICIES, clientNetwork } from '../../src/domains/identity/auth/attempt-limiter.ts';
import { createUser, createWorkspaceWith, login, postLogin, publicPost, startTestApp, uniqueEmail, type TestApp } from './helpers.ts';

const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;

describe('hardening', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('sets the security headers on successes and on every kind of error', async () => {
    const json = { 'content-type': 'application/json', origin: t.env.WEB_ORIGIN };
    const responses = {
      200: await t.app.inject({ url: '/health/live' }),
      401: await t.app.inject({ url: '/api/me' }),
      404: await t.app.inject({ url: '/nowhere' }),
      400: await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: '{oops' }),
      413: await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: `"${'x'.repeat(1_100_000)}"` }),
      'v1 401': await t.app.inject({ url: '/v1/models' }),
      'v1 404': await t.app.inject({ url: '/v1/nowhere' }),
    };
    for (const [label, res] of Object.entries(responses)) {
      expect(String(res.statusCode), label).toBe(label.replace('v1 ', ''));
      expect(res.headers, label).toMatchObject({
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'x-request-id': expect.any(String),
      });
      expect(res.headers['content-security-policy'], label).toContain("default-src 'none'");
      expect(res.headers['content-security-policy'], label).toContain("frame-ancestors 'none'");
      expect(res.headers, label).not.toHaveProperty('x-powered-by');
    }
  });

  it('rejects deeply nested JSON on every surface, before any handler sees it', async () => {
    const send = (url: string, payload: string) =>
      t.app.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/json', origin: t.env.WEB_ORIGIN } });
    const deep = await send('/api/auth/login', nested(MAX_JSON_DEPTH + 5));
    expect(deep.statusCode).toBe(400);
    expect(deep.json().error.code).toBe('JSON_TOO_DEEP');
    expect((await send('/api/auth/login', nested(400_000))).json().error.code).toBe('JSON_TOO_DEEP');
    // Allowed depth reaches the ordinary validation.
    expect((await send('/api/auth/login', nested(MAX_JSON_DEPTH - 1))).json().error.code).toBe('VALIDATION_ERROR');
    const v1 = await send('/v1/chat/completions', nested(1000));
    expect(v1.statusCode).toBe(400);
    expect(v1.body).not.toContain('INTERNAL');
  });

  it('limits invitation previews per address', async () => {
    const ip = 'fd00::99';
    const key = `auth:invitation:ip:${clientNetwork(ip)}`;
    const preview = (i: number) => publicPost(t, '/api/public/invitations/preview', { token: `guess-${i}` }, ip);
    for (let i = 0; i < ATTEMPT_POLICIES.invitation.perIp; i += 1) expect((await preview(i)).statusCode).toBe(400);
    const blocked = await preview(-1);
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    const { REDIS } = await import('../../src/common/tokens.ts');
    await t.app.get<{ del: (k: string) => Promise<number> }>(REDIS).del(key);
  });
});

describe('limiters with Redis down', () => {
  let t: TestApp;
  let healthy: TestApp;
  beforeAll(async () => {
    healthy = await startTestApp();
    // Nothing listens on port 1.
    t = await startTestApp({ env: { REDIS_URL: 'redis://127.0.0.1:1' } });
  });
  afterAll(async () => {
    await t.app.close();
    await healthy.app.close();
  });

  it('fails closed on every limited endpoint, even with correct credentials', async () => {
    const actor = await createUser(healthy);
    await createWorkspaceWith(healthy, actor);
    const { token, me } = await login(healthy, actor);
    const { SessionClient } = await import('./helpers.ts');
    const session = new SessionClient(t, token, me);
    const password = 'a-good-password';
    const started = Date.now();
    const responses = {
      login: await postLogin(t, actor.email, actor.password),
      resetRequest: await publicPost(t, '/api/auth/password-reset/request', { email: actor.email }),
      resetConfirm: await publicPost(t, '/api/auth/password-reset/confirm', { token: 'x', password }),
      preview: await publicPost(t, '/api/public/invitations/preview', { token: 'x' }),
      accept: await publicPost(t, '/api/public/invitations/accept', { token: 'x', name: 'x', password }),
      acceptSignedIn: await session.request('POST', '/api/me/invitations/accept', { token: 'x' }),
      access: await publicPost(t, '/api/public/access-requests', { company: 'c', name: 'n', email: uniqueEmail() }),
      passwordChange: await session.request('POST', '/api/me/password', { currentPassword: actor.password, newPassword: password }),
      deletion: await session.request('POST', '/api/me/delete', { password: actor.password }),
    };
    for (const [label, res] of Object.entries(responses)) {
      expect(res.statusCode, label).toBe(503);
      expect(res.json().error.code, label).toBe('SERVICE_UNAVAILABLE');
    }
    // Quickly: a request must not hang for as long as Redis is away.
    expect((Date.now() - started) / Object.keys(responses).length).toBeLessThan(2000);
    // Sessions do not depend on Redis, and nothing was changed.
    expect((await session.request('GET', '/api/me')).statusCode).toBe(200);
    await login(healthy, actor);
  });
});
