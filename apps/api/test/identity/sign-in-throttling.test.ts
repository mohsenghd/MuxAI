// H6: sign-in gets slower for whoever fails, and nobody can lock somebody else out.
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/common/security/crypto.ts';
import { REDIS } from '../../src/common/tokens.ts';
import { ATTEMPT_POLICIES, clientNetwork } from '../../src/domains/identity/auth/attempt-limiter.ts';
import { SIGN_IN_PAIR_FREE } from '../../src/domains/identity/auth/sign-in-limiter.ts';
import { createUser, postLogin, randomIp, startTestApp, uniqueEmail, type TestApp } from './helpers.ts';

const MAX_NETWORKS = ATTEMPT_POLICIES.login.perSubject;

describe('sign-in throttling', () => {
  let t: TestApp;
  let redis: Redis;
  beforeAll(async () => {
    t = await startTestApp();
    redis = t.app.get<Redis>(REDIS);
  });
  afterAll(async () => {
    await t.app.close();
  });

  const status = async (email: string, password: string, ip?: string) =>
    (await postLogin(t, email, password, ip)).statusCode;
  const pairKey = (ip: string, email: string) => `auth:login:pair:${clientNetwork(ip)}:${sha256Hex(email)}`;
  /** Lets the current wait pass without forgetting the failures. */
  const waitOver = async (key: string) => {
    const [count] = ((await redis.get(key)) ?? '').split(':');
    await redis.set(key, `${count}:0`, 'PX', 600_000);
  };

  it('an attacker at one address does not block the real user at another', async () => {
    const victim = await createUser(t);
    const attacker = randomIp();
    const answers: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      answers.push(await status(victim.email, 'guess', attacker));
      if (answers.at(-1) === 429 && i < 20) await waitOver(pairKey(attacker, victim.email));
    }
    expect(answers.filter((code) => code === 401).length).toBeGreaterThan(MAX_NETWORKS);
    expect(answers.at(-1)).toBe(429);
    expect(await status(victim.email, victim.password)).toBe(200);
    // Not even the right password helps the attacker's address before its wait is over.
    expect(await status(victim.email, victim.password, attacker)).toBe(429);
  });

  it('makes every further failure on one account wait longer, up to the limit', async () => {
    const { email, password } = await createUser(t);
    const ip = randomIp();
    for (let i = 0; i < SIGN_IN_PAIR_FREE; i += 1) expect(await status(email, 'wrong', ip)).toBe(401);
    const waits: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const blocked = await postLogin(t, email, 'wrong', ip);
      expect(blocked.statusCode).toBe(429);
      waits.push(blocked.json().error.details.retryAfterSeconds);
      await waitOver(pairKey(ip, email));
      expect(await status(email, 'wrong', ip)).toBe(401);
    }
    expect(waits.slice(0, 4)).toEqual([5, 10, 20, 40]);
    expect(waits.at(-1)).toBe(ATTEMPT_POLICIES.login.windowMs / 1000);
    // Other people at the same address are not affected, and a success starts over.
    const colleague = await createUser(t);
    expect(await status(colleague.email, colleague.password, ip)).toBe(200);
    await waitOver(pairKey(ip, email));
    expect(await status(email, password, ip)).toBe(200);
    expect(await redis.get(pairKey(ip, email))).toBeNull();
  });

  it('a blocked attempt does not extend the wait', async () => {
    const email = uniqueEmail('blocked');
    const ip = randomIp();
    for (let i = 0; i < SIGN_IN_PAIR_FREE; i += 1) await status(email, 'wrong', ip);
    const before = await redis.get(pairKey(ip, email));
    for (let i = 0; i < 5; i += 1) expect(await status(email, 'wrong', ip)).toBe(429);
    expect(await redis.get(pairKey(ip, email))).toBe(before);
  });

  it('a distributed attack does not lock the user out of the network they use', async () => {
    const victim = await createUser(t);
    const home = randomIp();
    expect(await status(victim.email, victim.password, home)).toBe(200);
    for (let i = 0; i < MAX_NETWORKS; i += 1) expect(await status(victim.email, 'guess')).toBe(401);
    expect(await status(victim.email, 'guess')).toBe(429);
    // Another address of the same network, also while the attack goes on.
    expect(await status(victim.email, victim.password, home.replace('::1', '::2'))).toBe(200);
    expect(await status(victim.email, victim.password, home)).toBe(200);
  });

  it('counts the networks of one IPv6 customer once per account', async () => {
    const victim = await createUser(t);
    const site = randomIp().split(':').slice(0, 3).join(':');
    for (let i = 1; i <= MAX_NETWORKS + 5; i += 1)
      expect(await status(victim.email, 'guess', `${site}:${i.toString(16)}::1`)).toBe(401);
    expect(await status(victim.email, victim.password)).toBe(200);
  });

  it('understands counters written by the previous version', async () => {
    const { email, password } = await createUser(t);
    const ip = randomIp();
    await redis.set(`auth:login:ip:${clientNetwork(ip)}`, '7', 'PX', 60_000);
    expect(await status(email, password, ip)).toBe(200);
    expect(await redis.get(`auth:login:ip:${clientNetwork(ip)}`)).toBe('7:0');
  });
});
