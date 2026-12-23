// H3: OPERATOR_SECOND_FACTOR=required: a platform operator without a second factor cannot do what
// the factor protects, on any domain's routes; nobody else notices the setting.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  SESSION_COOKIE,
  type MeResponse,
  type RecoveryCodesDto,
  type SecondFactorDto,
  type SecondFactorEnrolmentDto,
} from '@muxai/contracts';
import { totpCode, totpStep } from '../../src/common/security/totp.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { DOLLAR_PRICES } from '../billing/harness.ts';
import { actors, billingWrites } from '../billing/write-routes.ts';
import { fingerprint } from '../supply/adversarial/second-factor.ts';
import {
  createUser,
  createWorkspaceWith,
  decode32,
  login,
  publicPost,
  SessionClient,
  startTestApp,
  type Actor,
  type TestApp,
} from './helpers.ts';

const FACTOR = '/api/me/second-factor';
const KEYS = '/api/workspaces/current/api-keys';
const ENROL = 'SECOND_FACTOR_ENROLMENT_REQUIRED';

let t: TestApp;
let actor: Actor;
let operator: SessionClient;
beforeAll(async () => {
  t = await startTestApp({ env: { OPERATOR_SECOND_FACTOR: 'required' } });
});
beforeEach(async () => {
  t.clock.reset();
  actor = await createUser(t, { isPlatformOperator: true });
  operator = await login(t, actor);
});
afterAll(async () => {
  await t.app.close();
});

/** The data of a success, the code of a refusal. */
const post = async <T>(client: SessionClient, path: string, body: object = {}, status = 200): Promise<T> => {
  const res = await client.request('POST', path, body);
  expect(res.statusCode, `${path}: ${res.body}`).toBe(status);
  return (status < 300 ? res.json().data : res.json().error.code) as T;
};

/** Turns the factor on; returns codes that have not been used, one step later each time. */
const enrol = async (client: SessionClient, { password }: Actor) => {
  const begun = await post<SecondFactorEnrolmentDto>(client, `${FACTOR}/enrolment`, { password });
  const secret = decode32(begun.secret);
  const next = () => {
    t.clock.advance(30_000);
    return totpCode(secret, totpStep(t.clock.now()));
  };
  await post<RecoveryCodesDto>(client, `${FACTOR}/confirm`, { code: next() });
  return next;
};

it('an operator without one is refused on billing and identity routes, and nothing is written', async () => {
  const modelId = `model_${randomUUID()}`;
  await t.app.get(PricingService).publishPublicPrice(null, { modelId, prices: DOLLAR_PRICES });
  const plan = await billingWrites(t, modelId).createPlan(actors(actor.userId, await createWorkspaceWith(t, actor)));
  const status = `/api/admin/plans/${plan.id}/status`;
  const target = await createUser(t);
  const grant = `/api/admin/users/${target.userId}/operator`;

  // What works at once with a factor and no proof works without a factor as well.
  await post(operator, status, { active: false });
  await post(operator, grant, { enabled: false });

  const before = await fingerprint(t);
  for (const [path, body] of [
    [status, { active: true }],
    [grant, { enabled: true }],
    [grant, {}],
    [`/api/admin/payments/${randomUUID()}/approve`, {}],
    [`/api/admin/users/${target.userId}/password-reset`, {}],
  ] as const)
    expect(await post(operator, path, body, 403), path).toBe(ENROL);
  expect(await fingerprint(t)).toEqual(before);
  expect((await operator.request('GET', '/api/admin/users')).statusCode).toBe(200);

  await enrol(operator, actor);
  await post(operator, status, { active: true });
  await post(operator, status, { active: false });
});

it('signing in, status, enrolment and new recovery codes work, turning it off does not', async () => {
  expect((await operator.request('GET', FACTOR)).json<{ data: SecondFactorDto }>().data.enabled).toBe(false);
  const next = await enrol(operator, actor);
  await post(operator, `${FACTOR}/recovery-codes`, { code: next() });
  const { password, email } = actor;
  const res = await publicPost(t, '/api/auth/login', { email, password, code: next() });
  expect(res.statusCode, res.body).toBe(200);
  const token = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '';
  const session = new SessionClient(t, token, res.json<{ data: MeResponse }>().data);

  const code = next();
  const before = await fingerprint(t);
  expect(await post(session, `${FACTOR}/disable`, { password, code }, 409)).toBe('SECOND_FACTOR_MANDATORY');
  expect(await fingerprint(t)).toEqual(before);
  // The refused request did not use up its code.
  await post(session, `${FACTOR}/verify`, { code });
});

it('after a reset by another operator the next sensitive action needs a new enrolment', async () => {
  await enrol(operator, actor);
  const other = await createUser(t, { isPlatformOperator: true });
  const helper = await login(t, other);
  const reset = `/api/admin/users/${actor.userId}/second-factor/reset`;
  expect(await post(helper, reset, {}, 403)).toBe(ENROL);
  await enrol(helper, other);
  await post(helper, reset);

  const again = await login(t, actor);
  const grant = `/api/admin/users/${(await createUser(t)).userId}/operator`;
  expect(await post(again, grant, { enabled: true }, 403)).toBe(ENROL);
  await enrol(again, actor);
  await post(again, grant, { enabled: true });
});

it('the admin of a workspace is not affected, with a second factor or without one', async () => {
  const owner = await createUser(t);
  await createWorkspaceWith(t, owner);
  const admin = await login(t, owner);
  await post(admin, KEYS, { name: 'without' }, 201);
  const next = await enrol(admin, owner);
  await post(admin, KEYS, { name: 'with' }, 201);
  await post(admin, `${FACTOR}/disable`, { password: owner.password, code: next() });
  await post(admin, KEYS, { name: 'without again' }, 201);
});

it('unset means required in live mode only; the setting decides when it is there', async () => {
  const path = `/api/admin/users/${(await createUser(t)).userId}/operator`;
  const answer = async (mode: 'live' | 'demo', setting?: 'required' | 'optional') => {
    // The services read this very object.
    const { MUXAI_MODE, OPERATOR_SECOND_FACTOR } = t.env;
    Object.assign(t.env, { MUXAI_MODE: mode, OPERATOR_SECOND_FACTOR: setting });
    try {
      return (await operator.request('POST', path, { enabled: true })).statusCode;
    } finally {
      Object.assign(t.env, { MUXAI_MODE, OPERATOR_SECOND_FACTOR });
    }
  };
  expect([await answer('live'), await answer('demo')]).toEqual([403, 200]);
  expect([await answer('live', 'optional'), await answer('demo', 'required')]).toEqual([200, 403]);
});
