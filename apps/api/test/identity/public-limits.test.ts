// Abuse limits of the unauthenticated endpoints: per target and per client network, counted
// atomically in Redis, answered with 429 and Retry-After.
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDIS } from '../../src/common/tokens.ts';
import { ATTEMPT_POLICIES, clientNetwork, type AttemptKind } from '../../src/domains/identity/auth/attempt-limiter.ts';
import { listRoutes } from '../isolation/route-map.ts';
import { publicPost, randomIp, startTestApp, uniqueEmail, type TestApp } from './helpers.ts';

const unknownToken = () => uniqueEmail('token');
const email = () => uniqueEmail('limit');
interface Limited {
  route: string;
  kind: AttemptKind;
  target: () => string;
  body: (target: string) => object;
  /** Answer below the limit; none of the targets exists. */
  answer: number;
}
const LIMITED: Limited[] = [
  { route: '/api/auth/login', kind: 'login', target: email, body: (t) => ({ email: t, password: 'wrong' }), answer: 401 },
  {
    route: '/api/auth/password-reset/request',
    kind: 'password_reset_request',
    target: email,
    body: (t) => ({ email: t }),
    answer: 200,
  },
  {
    route: '/api/auth/password-reset/confirm',
    kind: 'password_reset_confirm',
    target: unknownToken,
    body: (t) => ({ token: t, password: 'a-good-password' }),
    answer: 400,
  },
  {
    route: '/api/public/access-requests',
    kind: 'access_request',
    target: email,
    body: (t) => ({ company: 'c', name: 'n', email: t }),
    answer: 201,
  },
  {
    route: '/api/public/invitations/preview',
    kind: 'invitation',
    target: unknownToken,
    body: (t) => ({ token: t }),
    answer: 400,
  },
  {
    route: '/api/public/invitations/accept',
    kind: 'invitation',
    target: unknownToken,
    body: (t) => ({ token: t, name: 'n', password: 'a-good-password' }),
    answer: 400,
  },
];

describe('limits of public endpoints', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('covers every public route that takes input', () => {
    const open = listRoutes(t).filter((r) => r.access === 'public' && r.method !== 'GET');
    expect(open.map((r) => r.path).sort()).toEqual(LIMITED.map((l) => l.route).sort());
  });

  const expectBlocked = (res: Awaited<ReturnType<typeof publicPost>>, kind: AttemptKind) => {
    expect(res.statusCode).toBe(429);
    const seconds = Number(res.headers['retry-after']);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(ATTEMPT_POLICIES[kind].windowMs / 1000);
    expect(res.json().error).toMatchObject({ code: 'TOO_MANY_ATTEMPTS', details: { retryAfterSeconds: seconds } });
  };

  describe.each(LIMITED)('$route', ({ route, kind, target, body, answer }) => {
    const { perIp, perSubject } = ATTEMPT_POLICIES[kind];

    it('limits one target across networks, also when called in parallel', async () => {
      const victim = target();
      const results = await Promise.all(Array.from({ length: perSubject + 3 }, () => publicPost(t, route, body(victim))));
      expect(results.filter((r) => r.statusCode === answer)).toHaveLength(perSubject);
      const blocked = results.filter((r) => r.statusCode !== answer);
      expect(blocked).toHaveLength(3);
      for (const res of blocked) expectBlocked(res, kind);
      expect((await publicPost(t, route, body(target()))).statusCode).toBe(answer);
    });

    it('limits one network across targets, until the window ends', async () => {
      const network = randomIp().replace('::1', '');
      const from = (host: number) => publicPost(t, route, body(target()), `${network}::${host.toString(16)}`);
      // Another address of the same /64 every time.
      const allowed = await Promise.all(Array.from({ length: perIp }, (_, i) => from(i + 1)));
      expect(new Set(allowed.map((r) => r.statusCode))).toEqual(new Set([answer]));
      expectBlocked(await from(0xffff), kind);
      expect((await publicPost(t, route, body(target()))).statusCode).toBe(answer);

      const key = `auth:${kind}:ip:${clientNetwork(`${network}::1`)}`;
      expect(await t.app.get<Redis>(REDIS).pexpire(key, 1)).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await from(1)).statusCode).toBe(answer);
    });
  });

  it.each([
    ['192.0.2.7', '192.0.2.7'],
    ['::ffff:192.0.2.7', '192.0.2.7'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:2::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['64:ff9b::192.0.2.7', '64:ff9b:0:0::/64'],
    ['1::', '1:0:0:0::/64'],
  ])('counts %s as %s', (ip, network) => {
    expect(clientNetwork(ip)).toBe(network);
  });
});
