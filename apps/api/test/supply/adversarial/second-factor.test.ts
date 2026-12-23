// Attacks on the second factor: which routes ask for it, and what counts as a proof.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROOF_TTL_MS } from '../../../src/domains/identity/auth/second-factor.service.ts';
import { startTestApp, type TestApp } from '../../identity/helpers.ts';
import { classifiedNames, privilegedRoutes } from './route-classes.ts';
import { FactoredOperator, fingerprint } from './second-factor.ts';

let t: TestApp;
let operator: FactoredOperator;
beforeAll(async () => {
  t = await startTestApp();
});
beforeEach(async () => {
  t.clock.reset();
  operator = await FactoredOperator.create(t);
});
afterAll(async () => {
  await t.app.close();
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

it('a refusal for want of a proof writes nothing at all', async () => {
  operator.outlive();
  const before = await fingerprint(t);
  await operator.unguarded(['operator', 'admin', 'reseller']);
  expect(await act()).toBe(REFUSED);
  expect(await fingerprint(t)).toEqual(before);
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
