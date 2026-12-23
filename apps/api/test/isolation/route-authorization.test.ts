// Authorization net over the whole application: every route of every domain has a known access
// class, and the guard enforces it. Adding a route that everybody or every member can reach means
// adding it to a list below, on purpose and in review.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';
import { listRoutes, type AccessClass, type Route } from './route-map.ts';

/** Reachable without any credentials. */
const PUBLIC = [
  'GET /api/meta',
  'GET /health/live',
  'GET /health/ready',
  'POST /api/auth/login',
  'POST /api/auth/password-reset/confirm',
  'POST /api/auth/password-reset/request',
  'POST /api/public/access-requests',
  'POST /api/public/invitations/accept',
  'POST /api/public/invitations/preview',
];

/** Any signed-in user, also without a workspace; the handler works on the user's own account. */
const ACCOUNT = [
  'GET /api/dev/mailbox', // decides by role itself; 404 in live mode
  'GET /api/downloads', // the signed link names the user
  'GET /api/me',
  'GET /api/me/second-factor',
  'GET /api/me/sessions',
  'GET /api/notifications', // without a workspace: operators only, decided by the handler
  'GET /api/notifications/unread-count',
  'PATCH /api/me',
  'POST /api/auth/logout',
  'POST /api/me/active-workspace',
  'POST /api/me/delete',
  'POST /api/me/invitations/accept',
  'POST /api/me/password',
  'POST /api/me/second-factor/confirm',
  'POST /api/me/second-factor/disable',
  'POST /api/me/second-factor/enrolment',
  'POST /api/me/second-factor/recovery-codes',
  'POST /api/me/second-factor/verify',
  'POST /api/me/sessions/:id/revoke',
  'POST /api/me/sessions/revoke-others',
  'POST /api/notifications/:id/read',
  'POST /api/notifications/read-all',
];

/** Every member of the active workspace, not only admins. */
const MEMBER = [
  'DELETE /api/studio/assistants/:id',
  'DELETE /api/studio/attachments/:id',
  'DELETE /api/studio/conversations/:id',
  'DELETE /api/studio/documents/:id',
  'DELETE /api/studio/media/jobs/:id',
  'GET /api/billing/budgets/me',
  'GET /api/billing/holds', // members: holds of their own requests
  'GET /api/billing/overview', // members: own spend, no balance
  'GET /api/billing/reports/credit-allocations', // members: own budget, no wallet
  'GET /api/billing/reports/subscriptions', // members: own seat
  'GET /api/billing/reports/usage', // members: own usage
  'GET /api/billing/usage', // members: own requests only
  'GET /api/limits',
  'GET /api/models',
  'GET /api/studio/assistants',
  'GET /api/studio/context',
  'GET /api/studio/conversations',
  'GET /api/studio/conversations/:id',
  'GET /api/studio/documents',
  'GET /api/studio/documents/:id/download',
  'GET /api/studio/media/jobs',
  'GET /api/studio/media/jobs/:id/files/:index',
  'GET /api/studio/media/models',
  'GET /api/subscriptions/allowance',
  'GET /api/subscriptions/plans',
  'GET /api/workspaces/current',
  'PATCH /api/studio/conversations/:id',
  'PATCH /api/studio/documents/:id',
  'POST /api/studio/assistants',
  'POST /api/studio/compare/estimate',
  'POST /api/studio/compare/run',
  'POST /api/studio/conversations',
  'POST /api/studio/conversations/:id/attachments',
  'POST /api/studio/conversations/:id/messages',
  'POST /api/studio/conversations/:id/regenerate',
  'POST /api/studio/documents',
  'POST /api/studio/documents/:id/retry',
  'POST /api/studio/media/estimate',
  'POST /api/studio/media/image-edits',
  'POST /api/studio/media/jobs',
  'POST /api/studio/media/jobs/:id/cancel',
  'POST /api/studio/media/transcriptions',
  'POST /api/studio/playground/estimate',
  'POST /api/studio/playground/run',
  'POST /api/studio/temporary/messages',
  'PUT /api/studio/assistants/:id',
];

describe('route authorization', () => {
  let t: TestApp;
  let routes: Route[];
  let member: SessionClient;
  let resellerMember: SessionClient;
  let admin: SessionClient;
  let resellerAdmin: SessionClient;
  let operator: SessionClient;
  let apiKey: string;

  beforeAll(async () => {
    t = await startTestApp({ env: { MUXAI_MODE: 'demo' } });
    routes = listRoutes(t);
    const owner = await createUser(t);
    const ws = await createWorkspaceWith(t, owner);
    admin = await login(t, owner);
    member = await login(t, await addMember(t, ws));
    const seller = await createUser(t);
    const resellerWs = await createWorkspaceWith(t, seller);
    await t.identity.setReseller(resellerWs, true);
    resellerAdmin = await login(t, seller);
    resellerMember = await login(t, await addMember(t, resellerWs));
    operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    const key = await admin.request('POST', '/api/workspaces/current/api-keys', { name: 'k' });
    apiKey = key.json<{ data: { secret: string } }>().data.secret;
  });
  afterAll(async () => {
    await t.app.close();
  });

  const of = (...classes: AccessClass[]) => routes.filter((r) => classes.includes(r.access));
  const names = (list: Route[]) => list.map((r) => r.name).sort();
  /** Names every route whose status is not in `allowed`, instead of stopping at the first. */
  const violations = async (
    list: Route[],
    call: (method: Parameters<SessionClient['request']>[0], url: string) => Promise<{ statusCode: number }>,
    allowed: number[],
  ) => {
    expect(list.length).toBeGreaterThan(0);
    const bad: string[] = [];
    for (const { name, method, path, controller } of list) {
      const { statusCode } = await call(method as 'GET', path.replace(/:\w+/g, 'x'));
      if (!allowed.includes(statusCode)) bad.push(`${name} (${controller}): ${statusCode}`);
    }
    return bad;
  };
  const as = (session: SessionClient) => (method: Parameters<SessionClient['request']>[0], url: string) =>
    session.request(method, url, method === 'GET' || method === 'DELETE' ? undefined : {});

  it('knows every route Fastify serves, so nothing bypasses the guard', () => {
    const known = new Set(routes.map((r) => r.name));
    // HEAD is generated from GET and runs the same handler and guard; OPTIONS * is CORS.
    const unknown = t.routes.filter((r) => r !== 'OPTIONS *' && !known.has(r.replace(/^HEAD /, 'GET ')));
    expect(unknown).toEqual([]);
    expect(routes.length).toBeGreaterThan(150);
    expect(new Set(names(routes)).size).toBe(routes.length);
  });

  it('exposes only the reviewed routes to the public, to accounts and to plain members', () => {
    expect(names(of('public'))).toEqual([...PUBLIC].sort());
    expect(names(of('account'))).toEqual([...ACCOUNT].sort());
    expect(names(of('member'))).toEqual([...MEMBER].sort());
  });

  it('keeps each URL space to its own access class', () => {
    const misplaced = routes.filter(({ path, access }) => {
      if (path.startsWith('/api/admin/')) return access !== 'operator';
      if (path.startsWith('/api/reseller/')) return access !== 'reseller';
      if (/^\/v1(beta)?\//.test(path)) return access !== 'api_key';
      return access === 'operator' || access === 'reseller' || access === 'api_key';
    });
    expect(names(misplaced)).toEqual([]);
  });

  it('answers 401 without credentials on every protected route, HEAD included', async () => {
    const anonymous = (method: Parameters<SessionClient['request']>[0], url: string) =>
      t.app.inject({ method, url, headers: { origin: t.env.WEB_ORIGIN } });
    const guarded = routes.filter((r) => r.access !== 'public');
    expect(await violations(guarded, anonymous, [401])).toEqual([]);
    const head = guarded.filter((r) => r.method === 'GET');
    expect(await violations(head, (_m, url) => t.app.inject({ method: 'HEAD', url }), [401])).toEqual([]);
  });

  it('answers 401 to an API key on session routes and to a session on API key routes', async () => {
    const withKey = (method: Parameters<SessionClient['request']>[0], url: string) =>
      t.app.inject({ method, url, headers: { authorization: `Bearer ${apiKey}`, origin: t.env.WEB_ORIGIN } });
    const sessionRoutes = of('account', 'member', 'admin', 'reseller', 'operator');
    expect(await violations(sessionRoutes, withKey, [401])).toEqual([]);
    expect(await violations(of('api_key'), as(admin), [401])).toEqual([]);
  });

  it('refuses plain members on every admin, reseller and operator route', async () => {
    for (const session of [member, resellerMember]) {
      expect(await violations(of('admin', 'reseller', 'operator'), as(session), [403])).toEqual([]);
    }
  });

  it('refuses admins on reseller and operator routes, and reseller admins on operator routes', async () => {
    expect(await violations(of('reseller', 'operator'), as(admin), [403])).toEqual([]);
    expect(await violations(of('operator'), as(resellerAdmin), [403])).toEqual([]);
  });

  it('gives an operator without a membership no workspace or reseller route', async () => {
    expect(await violations(of('member', 'admin', 'reseller'), as(operator), [403])).toEqual([]);
  });

  it('requires the CSRF token on every session route that changes state', async () => {
    const withoutToken = (method: Parameters<SessionClient['request']>[0], url: string) =>
      operator.request(method, url, {}, { 'x-muxai-csrf': 'wrong' });
    const changing = of('account', 'member', 'admin', 'reseller', 'operator').filter((r) => r.method !== 'GET');
    expect(await violations(changing, withoutToken, [403])).toEqual([]);
    expect((await operator.request('GET', '/api/me')).statusCode).toBe(200);
  });
});
