// Which client address counts behind reverse proxies (TRUSTED_PROXY_HOPS).
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '@muxai/config';
import { SESSION_COOKIE } from '@muxai/contracts';
import { ATTEMPT_POLICIES } from '../../src/domains/identity/auth/attempt-limiter.ts';
import { createUser, createWorkspaceWith, randomIp, startTestApp, uniqueEmail, type TestApp } from './helpers.ts';

describe('client address behind proxies', () => {
  let t: TestApp;
  afterEach(async () => {
    await t.app.close();
  });

  const signIn = (socket: string, forwarded: string | undefined, email: string, password = 'wrong-password', extra = {}) =>
    t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: socket,
      headers: { origin: t.env.WEB_ORIGIN, ...(forwarded ? { 'x-forwarded-for': forwarded } : {}), ...extra },
      payload: { email, password },
    });

  /** The address in the audit entry, the session row and the log line of a real sign-in. */
  async function recorded(socket: string, forwarded?: string) {
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const before = t.logs().length;
    const res = await signIn(socket, forwarded, actor.email, actor.password);
    expect(res.statusCode).toBe(200);
    const session = await t.db.session.findFirstOrThrow({ where: { userId: actor.userId } });
    const audit = await t.db.auditLogEntry.findFirstOrThrow({ where: { actorId: actor.userId, action: 'auth.login' } });
    const logged = /"remoteAddress":"([^"]+)"/.exec(t.logs().slice(before))?.[1];
    expect([session.ip, logged]).toEqual([audit.ip, audit.ip]);
    return audit.ip;
  }

  /** Failed sign-ins for different emails until the per-address limit answers 429. */
  async function sprayUntilBlocked(send: (i: number) => { socket: string; forwarded: string }): Promise<number | null> {
    for (let i = 0; i <= ATTEMPT_POLICIES.login.perIp; i += 1) {
      const { socket, forwarded } = send(i);
      if ((await signIn(socket, forwarded, uniqueEmail('spray'))).statusCode === 429) return i;
    }
    return null;
  }

  it('0 hops: a forged X-Forwarded-For changes nothing', async () => {
    t = await startTestApp();
    expect(t.env.TRUSTED_PROXY_HOPS).toBe(0);
    const socket = randomIp();
    expect(await recorded(socket, '203.0.113.7')).toBe(socket);
    // Another forged address each time: the limit still counts the socket.
    const attacker = randomIp();
    expect(await sprayUntilBlocked(() => ({ socket: attacker, forwarded: randomIp() }))).toBe(ATTEMPT_POLICIES.login.perIp);
  });

  it('1 hop: the entry of the proxy counts, entries further left are ignored', async () => {
    t = await startTestApp({ env: { TRUSTED_PROXY_HOPS: 1 } });
    const proxy = randomIp();
    const client = randomIp();
    expect(await recorded(proxy, client)).toBe(client);
    expect(await recorded(proxy, `203.0.113.7, ${client}`)).toBe(client);
    expect(await recorded(proxy)).toBe(proxy);
    // An attacker who varies the forged part is blocked; a neighbour behind the same proxy is not.
    const attacker = randomIp();
    const blockedAt = await sprayUntilBlocked(() => ({ socket: proxy, forwarded: `${randomIp()}, ${attacker}` }));
    expect(blockedAt).toBe(ATTEMPT_POLICIES.login.perIp);
    expect((await signIn(proxy, randomIp(), uniqueEmail('neighbour'))).statusCode).toBe(401);
  });

  it('2 hops: counts exactly two', async () => {
    t = await startTestApp({ env: { TRUSTED_PROXY_HOPS: 2 } });
    const client = randomIp();
    expect(await recorded(randomIp(), `203.0.113.7, ${client}, 10.0.0.2`)).toBe(client);
  });

  it('counts a forwarded address once, whatever port the proxy appends', async () => {
    t = await startTestApp({ env: { TRUSTED_PROXY_HOPS: 1 } });
    const address = `198.51.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
    const proxy = randomIp();
    expect(await sprayUntilBlocked((i) => ({ socket: proxy, forwarded: `${address}:${40_000 + i}` }))).toBe(
      ATTEMPT_POLICIES.login.perIp,
    );
  });

  it('keeps the session cookie Secure behind a proxy that ends TLS, whatever the headers say', async () => {
    const env: Partial<Env> = {
      TRUSTED_PROXY_HOPS: 1,
      NODE_ENV: 'production',
      MUXAI_MODE: 'live',
      WEB_ORIGIN: 'https://app.muxai.invalid',
      API_PUBLIC_URL: 'https://api.muxai.invalid',
      API_KEY_PEPPER: randomBytes(32).toString('hex'),
      CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    };
    t = await startTestApp({ env });
    const actor = await createUser(t);
    for (const headers of [{}, { 'x-forwarded-proto': 'https' }, { 'x-forwarded-proto': 'http' }]) {
      const res = await signIn(randomIp(), randomIp(), actor.email, actor.password, headers);
      expect(res.cookies.find((c) => c.name === SESSION_COOKIE)).toMatchObject({ secure: true, httpOnly: true });
    }
  });
});
