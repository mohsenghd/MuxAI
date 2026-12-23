import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER, SESSION_COOKIE } from '@muxai/contracts';
import { ATTEMPT_POLICIES } from '../../src/domains/identity/auth/attempt-limiter.ts';
import { SessionCookies } from '../../src/domains/identity/auth/session-cookies.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  postLogin,
  randomIp,
  startTestApp,
  uniqueEmail,
  type TestApp,
} from './helpers.ts';

const MINUTE = 60_000;
const { perIp: LOGIN_MAX_PER_IP, perSubject: LOGIN_MAX_PER_EMAIL } = ATTEMPT_POLICIES.login;

describe('authentication', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });
  afterEach(() => t.clock.reset());

  it('signs in, returns the profile and sets a hardened cookie', async () => {
    const actor = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, actor);
    const res = await postLogin(t, ` ${actor.email.toUpperCase()} `, actor.password);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      user: { id: actor.userId, email: actor.email, isPlatformOperator: false },
      activeWorkspaceId: workspaceId,
      memberships: [{ workspaceId, role: 'ADMIN', status: 'ACTIVE' }],
    });
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });
    expect(cookie?.secure).toBeUndefined();
    const stored = await t.db.session.findFirstOrThrow({ where: { userId: actor.userId } });
    expect(stored.tokenHash).toBe(createHash('sha256').update(cookie?.value ?? '').digest('hex'));
    const user = await t.db.user.findUniqueOrThrow({ where: { id: actor.userId } });
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect(res.body).not.toContain('argon2');
    expect(res.body).not.toContain(cookie?.value);
  });

  it('marks the cookie Secure when the web origin is https', async () => {
    const cookies = new SessionCookies({ ...t.env, WEB_ORIGIN: 'https://app.example.test' });
    const seen: unknown[] = [];
    const reply = {
      setCookie: (_name: string, _token: string, options: unknown) => seen.push(options),
      clearCookie: (_name: string, options: unknown) => seen.push(options),
    };
    cookies.set(reply as never, 'token');
    cookies.clear(reply as never);
    expect(seen).toHaveLength(2);
    for (const options of seen) expect(options).toMatchObject({ secure: true, httpOnly: true, sameSite: 'lax' });
  });

  it('answers a wrong password and an unknown email identically', async () => {
    const actor = await createUser(t);
    const wrong = await postLogin(t, actor.email, 'not-the-password');
    const unknown = await postLogin(t, uniqueEmail('nobody'), 'not-the-password');
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual(wrong.json());
    expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.cookies).toEqual([]);
  });

  it('rejects malformed input and foreign origins', async () => {
    expect((await postLogin(t, 'not-an-email', 'x')).statusCode).toBe(400);
    const actor = await createUser(t);
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://evil.example' },
      payload: { email: actor.email, password: actor.password },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('refuses suspended users, also for sessions that already exist', async () => {
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    await t.db.user.update({ where: { id: actor.userId }, data: { status: 'SUSPENDED' } });
    expect((await session.request('GET', '/api/me')).statusCode).toBe(401);
    const res = await postLogin(t, actor.email, actor.password);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('blocks an email atomically after the limit, even with the correct password', async () => {
    const actor = await createUser(t);
    const attempts = await Promise.all(
      Array.from({ length: LOGIN_MAX_PER_EMAIL + 5 }, () => postLogin(t, actor.email, 'wrong')),
    );
    expect(attempts.filter((r) => r.statusCode === 401)).toHaveLength(LOGIN_MAX_PER_EMAIL);
    expect(attempts.filter((r) => r.statusCode === 429)).toHaveLength(5);
    const blocked = await postLogin(t, actor.email, actor.password);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toMatchObject({ code: 'TOO_MANY_ATTEMPTS' });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('blocks an IP that sprays many emails; a success does not reset its failures', async () => {
    const actor = await createUser(t);
    const ip = randomIp();
    for (let i = 0; i < LOGIN_MAX_PER_IP - 1; i += 1) {
      expect((await postLogin(t, uniqueEmail('spray'), 'wrong', ip)).statusCode).toBe(401);
    }
    expect((await postLogin(t, actor.email, actor.password, ip)).statusCode).toBe(200);
    expect((await postLogin(t, uniqueEmail('spray'), 'wrong', ip)).statusCode).toBe(401);
    expect((await postLogin(t, actor.email, actor.password, ip)).statusCode).toBe(429);
    expect((await postLogin(t, actor.email, actor.password)).statusCode).toBe(200);
  });

  it('expires idle sessions, slides on use and enforces the absolute limit', async () => {
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const idleMs = t.env.SESSION_IDLE_MINUTES * MINUTE;
    const absoluteMs = t.env.SESSION_ABSOLUTE_HOURS * 60 * MINUTE;

    const idle = await login(t, actor);
    t.clock.advance(idleMs - MINUTE);
    expect((await idle.request('GET', '/api/me')).statusCode).toBe(200);
    t.clock.advance(idleMs - MINUTE);
    expect((await idle.request('GET', '/api/me')).statusCode).toBe(200);
    t.clock.advance(idleMs + MINUTE);
    expect((await idle.request('GET', '/api/me')).statusCode).toBe(401);

    t.clock.reset();
    const busy = await login(t, actor);
    let elapsed = 0;
    while (elapsed + idleMs / 2 < absoluteMs) {
      t.clock.advance(idleMs / 2);
      elapsed += idleMs / 2;
      expect((await busy.request('GET', '/api/me')).statusCode).toBe(200);
    }
    t.clock.advance(absoluteMs - elapsed + 1000);
    expect((await busy.request('GET', '/api/me')).statusCode).toBe(401);
  });

  it('revokes the session on logout', async () => {
    const actor = await createUser(t);
    const session = await login(t, actor);
    const other = await login(t, actor);
    const res = await session.request('POST', '/api/auth/logout');
    expect(res.json()).toEqual({ data: { ok: true } });
    expect(res.cookies.find((c) => c.name === SESSION_COOKIE)?.value).toBe('');
    expect((await session.request('GET', '/api/me')).statusCode).toBe(401);
    expect((await other.request('GET', '/api/me')).statusCode).toBe(200);
  });

  it('requires the session CSRF token and the web origin on state changes', async () => {
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    const other = await login(t, actor);
    const url = '/api/workspaces/current/api-keys';
    const attempt = (headers: Record<string, string>) =>
      t.app.inject({ method: 'POST', url, cookies: { [SESSION_COOKIE]: session.token }, headers, payload: { name: 'k' } });

    expect((await attempt({})).json().error.code).toBe('CSRF_INVALID');
    expect((await attempt({ [CSRF_HEADER]: other.me.csrfToken })).json().error.code).toBe('CSRF_INVALID');
    const foreign = await attempt({ origin: 'http://localhost:9999', [CSRF_HEADER]: session.me.csrfToken });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.code).toBe('ORIGIN_NOT_ALLOWED');
    expect((await attempt({ origin: 'null', [CSRF_HEADER]: session.me.csrfToken })).statusCode).toBe(403);
    expect(await t.db.apiKey.count({ where: { workspaceId: session.me.activeWorkspaceId ?? '' } })).toBe(0);
    expect((await session.request('POST', url, { name: 'k' })).statusCode).toBe(201);
  });

  it('reads role changes from the database on the next request', async () => {
    const actor = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    expect((await session.request('GET', '/api/workspaces/current/api-keys')).statusCode).toBe(200);
    await t.db.membership.updateMany({ where: { workspaceId }, data: { role: 'MEMBER' } });
    expect((await session.request('GET', '/api/workspaces/current/api-keys')).statusCode).toBe(403);
  });

  it('switches workspace only to an active membership', async () => {
    const actor = await createUser(t);
    const first = await createWorkspaceWith(t, actor);
    const second = await createWorkspaceWith(t, actor, 'MEMBER');
    const session = await login(t, actor);
    expect(session.me.activeWorkspaceId).toBe(first);
    const res = await session.request('POST', '/api/me/active-workspace', { workspaceId: second });
    expect(res.json().data.activeWorkspaceId).toBe(second);
    expect((await session.request('GET', '/api/me')).json().data.activeWorkspaceId).toBe(second);

    await t.db.membership.updateMany({ where: { workspaceId: second }, data: { status: 'SUSPENDED' } });
    const me = await session.request('GET', '/api/me');
    expect(me.json().data.activeWorkspaceId).toBeNull();
    const blocked = await session.request('GET', '/api/workspaces/current/api-keys');
    expect(blocked.json().error.code).toBe('NO_ACTIVE_WORKSPACE');
    expect((await session.request('POST', '/api/me/active-workspace', { workspaceId: second })).statusCode).toBe(404);
    expect((await session.request('POST', '/api/me/active-workspace', { workspaceId: first })).statusCode).toBe(200);
  });

  it('audits sign-ins and keeps the audit log append-only', async () => {
    const actor = await createUser(t);
    await postLogin(t, actor.email, 'wrong');
    await login(t, actor);
    const entries = await t.db.auditLogEntry.findMany({
      where: { OR: [{ actorId: actor.userId }, { targetId: actor.userId }] },
      orderBy: { occurredAt: 'asc' },
    });
    expect(entries.map((e) => e.action)).toEqual(['auth.login_failed', 'auth.login']);
    expect(entries[1]?.requestId).toBeTruthy();
    const id = entries[0]?.id ?? '';
    await expect(t.db.auditLogEntry.update({ where: { id }, data: { action: 'x' } })).rejects.toThrow(/append-only/);
    await expect(t.db.auditLogEntry.delete({ where: { id } })).rejects.toThrow(/append-only/);
    await expect(t.db.$executeRaw`TRUNCATE audit_log`).rejects.toThrow(/append-only/);
  });
});
