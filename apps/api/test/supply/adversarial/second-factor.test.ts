// Attacks on the second factor: which routes ask for it, and what counts as a proof.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROOF_TTL_MS } from '../../../src/domains/identity/auth/second-factor.service.ts';
import { createUser, type TestApp } from '../../identity/helpers.ts';
import { classifiedNames, privilegedRoutes } from './route-classes.ts';
import { FactoredOperator, fingerprint } from './second-factor.ts';
import { World } from './world.ts';

let w: World;
let t: TestApp;
let operator: FactoredOperator;
beforeAll(async () => {
  w = await World.start();
  t = w.t;
});
beforeEach(async () => {
  t.clock.reset();
  operator = await FactoredOperator.create(t);
});
afterAll(async () => {
  await w.stop();
});

/** Records money. An empty body gets past the guard and is refused by the validation. */
const act = async (session = operator.session) => {
  const res = await session.request('POST', '/api/admin/supply/expenses', {});
  return res.json<{ error: { code: string } }>().error.code;
};
const REFUSED = 'SECOND_FACTOR_STEP_UP';
const PASSED = 'VALIDATION_ERROR';

it('every state-changing operator, admin and reseller route is classified', () => {
  const routes = privilegedRoutes(t);
  expect(routes.length).toBeGreaterThan(100);
  expect(routes.filter((route) => route.class === null).map((route) => route.name)).toEqual([]);
  const known = new Set(routes.map((route) => route.name));
  expect(classifiedNames().filter((name) => !known.has(name))).toEqual([]);
});

it.each(['operator', 'admin', 'reseller'])(
  'no %s route that moves money, sets a price or changes a key works without a recent proof',
  async (surface) => {
    operator.outlive();
    expect(await operator.unguarded([surface])).toEqual([]);
  },
);

it('what stops something works at once, without a proof', async () => {
  operator.outlive();
  const stops: [method: string, path: string, body: object][] = [
    ...privilegedRoutes(t)
      .filter((route) => route.class === 'protective' && route.access === 'operator')
      .map((route): [string, string, object] => [route.method, route.path, {}]),
    ['POST', '/api/admin/plans/:id/status', { active: false }],
    ['PATCH', '/api/admin/billing/settings', { alerts: {} }],
    ...['READY', 'PENDING_VERIFICATION', 'MAINTENANCE', 'SUSPENDED', 'DISABLED'].flatMap(
      (to): [string, string, object][] => [
        ['POST', '/api/admin/supply/accounts/:id/transition', { to }],
        ['POST', '/api/admin/supply/accounts/bulk', { action: 'transition', to }],
      ],
    ),
    ['POST', '/api/admin/supply/accounts/:id/routing', { enabled: false }],
    ['POST', '/api/admin/supply/accounts/bulk', { action: 'disable_routing' }],
  ];
  expect(stops.length).toBeGreaterThan(10);
  for (const [method, path, body] of stops) {
    const url = path.replaceAll(/:\w+/g, 'nothing');
    const res = await operator.session.request(method as 'POST', url, body);
    expect(res.body, path).not.toContain(REFUSED);
  }
});

it('a refusal for want of a proof writes nothing at all', async () => {
  operator.outlive();
  const before = await fingerprint(t);
  await operator.unguarded(['operator', 'admin', 'reseller']);
  expect(await act()).toBe(REFUSED);
  expect(await fingerprint(t)).toEqual(before);
});

it('a bulk action or an import is as sensitive as what it does, however it is spelled', async () => {
  const routes = privilegedRoutes(t).filter(({ name }) => /bulk|import|batch/i.test(name));
  expect(routes.map(({ path }) => path.split('/').at(-1)).sort()).toEqual(['bulk', 'import']);
  operator.outlive();
  const before = await fingerprint(t);
  const post = async (path: string, body: object) => {
    const res = await operator.session.request('POST', `/api/admin/supply/accounts/${path}`, body);
    return res.json<{ error?: { code: string } }>().error?.code;
  };
  const accountIds = ['nothing'];
  for (const dryRun of [undefined, null, false, 0, 1, 'true', 'false', [true], { value: true }])
    expect(await post('import', { csv: 'x', dryRun }), String(dryRun)).toBe(REFUSED);
  expect(await post('bulk', { action: 'enable_routing', accountIds })).toBe(REFUSED);
  // Nothing but the exact word is the action, and only the exact word is accepted.
  for (const action of ['ENABLE_ROUTING', ' enable_routing', ['enable_routing']])
    expect(await post('bulk', { action, accountIds }), String(action)).toBe(PASSED);
  expect(await fingerprint(t)).toEqual(before);
});

it('a refusal does not tell whether its target exists', async () => {
  const customer = await w.customer();
  const { accounts, agreementId } = await w.supply(customer, 1);
  const { userId } = await createUser(t);
  const targets: [path: string, id: string, body: object][] = [
    ['/api/admin/supply/accounts/:id/credential/link', accounts[0]!, {}],
    ['/api/admin/supply/accounts/:id/terms', accounts[0]!, {}],
    ['/api/admin/supply/accounts/:id/routing', accounts[0]!, { enabled: true }],
    ['/api/admin/supply/agreements/:id/approve', agreementId, {}],
    ['/api/admin/users/:id/operator', userId, { enabled: true }],
    ['/api/admin/users/:id/password-reset', userId, {}],
    ['/api/admin/users/:id/second-factor/reset', userId, {}],
  ];
  operator.outlive();
  for (const [path, id, body] of targets) {
    const answers = [];
    for (const target of [id, 'nothing', '%00', '..%2f']) {
      const res = await operator.session.request('POST', path.replace(':id', target), body);
      const { requestId: _, ...error } = res.json<{ error: Record<string, unknown> }>().error;
      answers.push(JSON.stringify([res.statusCode, error]));
    }
    expect(new Set(answers.slice(0, 2)).size, path).toBe(1);
    expect(answers[0]).toContain(REFUSED);
    expect(answers.join(), path).not.toContain(id);
  }
});

describe('a proof', () => {
  it('ends with its lifetime, to the second, and is not prolonged by use', async () => {
    expect(await act()).toBe(PASSED);
    t.clock.advance(PROOF_TTL_MS - 5_000);
    expect(await act()).toBe(PASSED);
    t.clock.advance(5_000);
    expect(await act()).toBe(REFUSED);
  });

  it('belongs to one session, and does not come back with a new one', async () => {
    const other = await operator.open(operator.nextCode());
    operator.outlive();
    expect((await operator.verify(operator.nextCode())).statusCode).toBe(200);
    expect([await act(), await act(other)]).toEqual([PASSED, REFUSED]);
    await operator.session.request('POST', '/api/auth/logout');
    expect(
      (await operator.session.request('POST', '/api/admin/supply/expenses', {})).statusCode,
    ).toBe(401);
    expect(await act(other)).toBe(REFUSED);
  });

  it('cannot be had twice from one code, not even at the same moment', async () => {
    const sessions = [operator.session];
    for (let i = 0; i < 3; i += 1) sessions.push(await operator.open(operator.nextCode()));
    for (let round = 0; round < 5; round += 1) {
      operator.outlive();
      const code = operator.nextCode();
      const results = await Promise.all(sessions.map((s) => operator.verify(code, s)));
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403, 403, 403]);
      const passed = await Promise.all(sessions.map((s) => act(s)));
      expect(passed.filter((c) => c === PASSED)).toHaveLength(1);
      expect((await operator.signIn(code)).statusCode).toBe(401);
    }
  });

  it('cannot be had from a code older than the last one used', async () => {
    operator.outlive();
    const older = operator.code();
    expect((await operator.verify(operator.nextCode())).statusCode).toBe(200);
    expect((await operator.verify(older)).statusCode).toBe(403);
    expect((await operator.signIn(older)).statusCode).toBe(401);
  });

  it('cannot be had twice from one recovery code, not even at the same moment', async () => {
    const other = await operator.open(operator.nextCode());
    for (const code of operator.recoveryCodes.slice(0, 4)) {
      operator.outlive();
      const results = await Promise.all([
        operator.verify(code),
        operator.verify(code, other),
        operator.signIn(code),
      ]);
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect((await operator.verify(code)).statusCode).toBe(403);
    }
    // Used at sign-in, useless for a proof.
    const [last = ''] = operator.recoveryCodes.slice(4);
    await operator.open(last);
    expect((await operator.verify(last, other)).statusCode).toBe(403);
  });

  it('cannot be guessed in parallel', async () => {
    operator.outlive();
    const good = operator.nextCode();
    const wrong = Array.from({ length: 40 }, (_, i) => String(i).padStart(6, '0')).filter(
      (code) => ![-1, 0, 1].some((step) => operator.code(step) === code),
    );
    const results = await Promise.all(wrong.map((code) => operator.verify(code)));
    const tried = results.filter((r) => r.statusCode === 403).length;
    expect(tried).toBeLessThanOrEqual(10);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(results.length - tried);
    expect((await operator.verify(good)).statusCode).toBe(429);
    expect(await act()).toBe(REFUSED);
  });
});
