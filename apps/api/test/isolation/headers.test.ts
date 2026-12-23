// The exact response headers of the API, and what a foreign origin gets.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, createWorkspaceWith, login, startTestApp, type SessionClient, type TestApp } from '../identity/helpers.ts';
import { listRoutes } from './route-map.ts';

/** Every header an API response carries, besides date, length and request ID. A new one is reviewed here. */
const EXACT = {
  'cache-control': 'no-store',
  connection: 'keep-alive',
  'content-security-policy': "default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none'",
  'content-type': 'application/json; charset=utf-8',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-site',
  'origin-agent-cluster': '?1',
  'referrer-policy': 'no-referrer',
  vary: 'Origin',
  'x-content-type-options': 'nosniff',
  'x-dns-prefetch-control': 'off',
  'x-download-options': 'noopen',
  'x-frame-options': 'DENY',
  'x-permitted-cross-domain-policies': 'none',
  'x-xss-protection': '0',
};
const FOREIGN = ['https://evil.example', 'http://localhost:3999', 'http://localhost', 'null'];
type Method = Parameters<SessionClient['request']>[0];

describe('response headers and foreign origins', () => {
  let t: TestApp;
  let session: SessionClient;
  let operator: SessionClient;
  beforeAll(async () => {
    t = await startTestApp();
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    session = await login(t, actor);
    operator = await login(t, await createUser(t, { isPlatformOperator: true }));
  });
  afterAll(async () => {
    await t.app.close();
  });

  const reviewed = (headers: Record<string, unknown>) => {
    const { date, 'content-length': length, 'x-request-id': requestId, ...rest } = headers;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number(length)).toBeGreaterThan(0);
    expect(date).toBeTruthy();
    return rest;
  };

  it('sends exactly the reviewed header set, on success and on errors', async () => {
    const own = {
      ...EXACT,
      'access-control-allow-origin': t.env.WEB_ORIGIN,
      'access-control-allow-credentials': 'true',
      'access-control-expose-headers': 'x-request-id, retry-after, content-disposition',
    };
    expect(reviewed((await session.request('GET', '/api/me')).headers)).toEqual(own);
    expect(reviewed((await session.request('GET', '/api/admin/users')).headers)).toEqual(own);
    expect(reviewed((await session.request('GET', `/api/${randomUUID()}`)).headers)).toEqual(own);
  });

  it('gives a foreign origin no CORS allowance', async () => {
    for (const origin of FOREIGN) {
      const read = await session.request('GET', '/api/me', undefined, { origin });
      expect(read.headers, origin).not.toHaveProperty('access-control-allow-origin');
      const preflight = await t.app.inject({
        method: 'OPTIONS',
        url: '/api/me',
        headers: { origin, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'x-muxai-csrf' },
      });
      expect(preflight.headers, origin).not.toHaveProperty('access-control-allow-origin');
    }
  });

  it('refuses a foreign origin on every state-changing session route, even with a valid CSRF token', async () => {
    const routes = listRoutes(t).filter((r) => r.method !== 'GET' && !['public', 'api_key'].includes(r.access));
    expect(routes.length).toBeGreaterThan(80);
    const wrong: string[] = [];
    for (const { name, method, path } of routes) {
      const url = path.replace(/:\w+/g, 'x');
      const res = await operator.request(method as Method, url, {}, { origin: 'https://evil.example' });
      const { code } = res.json<{ error: { code: string } }>().error;
      const refused = res.statusCode === 403 && code === 'ORIGIN_NOT_ALLOWED';
      if (!refused || 'access-control-allow-origin' in res.headers) wrong.push(`${name}: ${res.statusCode} ${code}`);
    }
    expect(wrong).toEqual([]);
    expect((await operator.request('GET', '/api/me')).statusCode).toBe(200);
  });
});
