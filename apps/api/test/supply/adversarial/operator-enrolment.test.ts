// Attacks on the rule that an operator must have a second factor: what one without it can still do,
// how an operator could end up without it, and whether anybody can be locked out for good.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreatedInvitation, MeResponse, SecondFactorEnrolmentDto } from '@muxai/contracts';
import { SESSION_COOKIE } from '@muxai/contracts';
import { totpCode, totpStep } from '../../../src/common/security/totp.ts';
import {
  ENROLMENT_TTL_MS,
  SecondFactorService,
} from '../../../src/domains/identity/auth/second-factor.service.ts';
import {
  createUser,
  createWorkspaceWith,
  decode32,
  login,
  publicPost,
  SessionClient,
  tokenOf,
  uniqueEmail,
  type Actor,
  type TestApp,
} from '../../identity/helpers.ts';
import { Gate } from './overlap.ts';
import { privilegedRoutes } from './route-classes.ts';
import { FactoredOperator, fingerprint, unguarded } from './second-factor.ts';
import { World, type Customer } from './world.ts';

const ENROL = 'SECOND_FACTOR_ENROLMENT_REQUIRED';
const STEP_UP = 'SECOND_FACTOR_STEP_UP';
const PASSED = 'VALIDATION_ERROR';
const FACTOR = '/api/me/second-factor';
const KEYS = '/api/workspaces/current/api-keys';
const SURFACES = ['operator', 'admin', 'reseller'];

let w: World;
let t: TestApp;
let gate: Gate;
let customer: Customer;
/** An operator without a factor, who is also the admin of a reseller workspace. */
let bare: { actor: Actor; session: SessionClient };
beforeAll(async () => {
  w = await World.start();
  t = w.t;
  gate = await Gate.open(t.env.DATABASE_URL);
  customer = await w.customer();
});
beforeEach(async () => {
  t.clock.reset();
  const actor = await createUser(t, { isPlatformOperator: true });
  const id = await createWorkspaceWith(t, actor);
  await t.db.workspace.update({ where: { id }, data: { isReseller: true } });
  bare = { actor, session: await login(t, actor) };
  // The services read this very object. The world itself was built by an operator without a factor.
  t.env.OPERATOR_SECOND_FACTOR = 'required';
});
afterEach(() => {
  vi.restoreAllMocks();
  t.env.OPERATOR_SECOND_FACTOR = 'optional';
});
afterAll(async () => {
  await gate.close();
  await w.stop();
});

const post = async (session: SessionClient, url: string, body: object = {}) => {
  const res = await session.request('POST', url, body);
  return res.statusCode < 300 ? 'OK' : res.json<{ error: { code: string } }>().error.code;
};
/** A guarded action. An empty body gets past the guard and is refused by the validation. */
const act = (session = bare.session) => post(session, '/api/admin/supply/expenses');
const operatorRights = (by: SessionClient, { userId }: Actor, enabled: boolean) =>
  post(by, `/api/admin/users/${userId}/operator`, { enabled });
const reset = (by: SessionClient, { userId }: Actor) =>
  post(by, `/api/admin/users/${userId}/second-factor/reset`);

const begin = async (session: SessionClient, { password }: Actor): Promise<Buffer> => {
  const res = await session.request('POST', `${FACTOR}/enrolment`, { password });
  expect(res.statusCode, res.body).toBe(200);
  return decode32(res.json<{ data: SecondFactorEnrolmentDto }>().data.secret);
};
const codeOf = (secret: Buffer) => totpCode(secret, totpStep(t.clock.now()));
const enrol = async (session: SessionClient, actor: Actor): Promise<void> => {
  const code = codeOf(await begin(session, actor));
  expect(await post(session, `${FACTOR}/confirm`, { code })).toBe('OK');
};

describe('without a factor', () => {
  it.each(SURFACES)('no guarded %s route answers, with any body', async (surface) => {
    expect(await unguarded(t, bare.session, [surface], ENROL)).toEqual([]);
  });

  it('no refusal writes anything', async () => {
    const before = await fingerprint(t);
    await unguarded(t, bare.session, SURFACES, ENROL);
    expect(await fingerprint(t)).toEqual(before);
  });

  it('a body that only looks like a dry run or a stop is refused', async () => {
    const attempts: [url: string, body: object][] = [
      ...[undefined, null, false, 0, 1, 'true', [true], { value: true }].map(
        (dryRun): [string, object] => ['/accounts/import', { csv: 'x', dryRun }],
      ),
      ['/accounts/import', [{ dryRun: true }]],
      ...[undefined, null, 0, 'false', [false], true].map((enabled): [string, object] => [
        '/accounts/nothing/routing',
        { enabled },
      ]),
      ['/accounts/nothing/routing', [{ enabled: false }]],
    ];
    for (const [url, body] of attempts)
      expect(
        await post(bare.session, `/api/admin/supply${url}`, body),
        `${url} ${JSON.stringify(body)}`,
      ).toBe(ENROL);
  });

  it('what stops something works at once', async () => {
    const routes = privilegedRoutes(t).filter(
      (route) => route.class === 'protective' && route.access === 'operator',
    );
    expect(routes.length).toBeGreaterThan(5);
    for (const { method, path } of routes) {
      const url = path.replaceAll(/:\w+/g, 'nothing');
      const res = await bare.session.request(method as 'POST', url, {});
      expect(res.body, path).not.toContain('SECOND_FACTOR');
    }
  });

  it('the refusal is the same whether the target exists, and says nothing about it', async () => {
    const paths = [
      `/api/admin/users/:id/password-reset ${customer.principal.userId}`,
      `/api/admin/users/:id/second-factor/reset ${customer.principal.userId}`,
    ];
    for (const entry of paths) {
      const [path = '', id = ''] = entry.split(' ');
      const answers = [];
      for (const target of [id, 'nothing']) {
        const res = await bare.session.request('POST', path.replace(':id', target), {});
        const { requestId: _, ...error } = res.json<{ error: Record<string, unknown> }>().error;
        answers.push([res.statusCode, error]);
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]).toEqual([403, { code: ENROL, message: expect.any(String) as string }]);
    }
  });

  it('somebody who is no operator does not learn that the rule exists', async () => {
    expect(await act(customer.admin)).toBe('FORBIDDEN');
    expect(await act(customer.member)).toBe('FORBIDDEN');
  });

  it('a key made before the rule serves the models and opens no operator route', async () => {
    t.env.OPERATOR_SECOND_FACTOR = 'optional';
    const res = await bare.session.request('POST', KEYS, { name: 'before' });
    expect(res.statusCode, res.body).toBe(201);
    const { secret } = res.json<{ data: { secret: string } }>().data;
    t.env.OPERATOR_SECOND_FACTOR = 'required';
    const headers = { authorization: `Bearer ${secret}` };
    const call = (method: 'GET' | 'POST', url: string) =>
      t.app.inject({ method, url, headers, ...(method === 'POST' ? { payload: {} } : {}) });
    expect((await call('GET', '/v1/models')).statusCode).toBe(200);
    expect((await call('POST', '/api/admin/supply/expenses')).statusCode).toBeGreaterThan(400);
    expect((await call('POST', KEYS)).statusCode).toBeGreaterThan(400);
  });
});

describe('a second person as the way around', () => {
  /** How far somebody gets with an invitation as admin to an address of their own choice. */
  async function takeOver(by: SessionClient, url: string, body: object): Promise<string[]> {
    const invited = await by.request('POST', url, body);
    if (invited.statusCode !== 201) {
      expect([ENROL, STEP_UP]).toContain(invited.json<{ error: { code: string } }>().error.code);
      return [];
    }
    const steps = ['invited as admin'];
    const { inviteUrl } = invited.json<{ data: CreatedInvitation }>().data;
    const accepted = await publicPost(t, '/api/public/invitations/accept', {
      token: tokenOf(inviteUrl),
      name: 'Accomplice',
      password: 'a long password of my own',
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const token = accepted.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '';
    const accomplice = new SessionClient(t, token, accepted.json<{ data: MeResponse }>().data);
    const key = await accomplice.request('POST', KEYS, { name: 'mine' });
    if (key.statusCode === 201) steps.push('holds a key that spends the wallet');
    return steps;
  }

  it('an operator without a factor cannot take over the wallet of a customer', async () => {
    const url = `/api/admin/workspaces/${customer.workspaceId}/admin-invitation`;
    expect(await takeOver(bare.session, url, { email: uniqueEmail('accomplice') })).toEqual([]);
  });

  it('nor can one whose proof is too old', async () => {
    const operator = await FactoredOperator.create(t);
    operator.outlive();
    const url = `/api/admin/workspaces/${customer.workspaceId}/admin-invitation`;
    expect(await takeOver(operator.session, url, { email: uniqueEmail('accomplice') })).toEqual([]);
  });

  it('an admin whose proof is too old cannot get a key through a second admin', async () => {
    const admin = await FactoredOperator.create(t);
    admin.outlive();
    expect(await post(admin.session, KEYS, { name: 'mine' })).toBe(STEP_UP);
    const body = { email: uniqueEmail('accomplice'), role: 'ADMIN' };
    const url = '/api/workspaces/current/invitations';
    expect(await takeOver(admin.session, url, body)).toEqual([]);
  });
});

describe('the role changes while a session is open', () => {
  it('granted: the next guarded action needs an enrolment; taken away: nothing is left', async () => {
    const granting = await FactoredOperator.create(t);
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    expect(await post(session, KEYS, { name: 'as a customer' })).toBe('OK');
    expect(await operatorRights(granting.session, actor, true)).toBe('OK');
    expect(await act(session)).toBe(ENROL);
    expect(await post(session, KEYS, { name: 'as an operator' })).toBe(ENROL);
    expect(await operatorRights(granting.session, actor, false)).toBe('OK');
    expect(await act(session)).toBe('FORBIDDEN');
    expect(await post(session, KEYS, { name: 'as a customer again' })).toBe('OK');
  });

  it('demoted, turned off, promoted again: still nothing without a new enrolment', async () => {
    const helper = await FactoredOperator.create(t);
    const operator = await FactoredOperator.create(t);
    const turnOff = () =>
      post(operator.session, `${FACTOR}/disable`, {
        password: operator.actor.password,
        code: operator.nextCode(),
      });
    expect(await turnOff()).toBe('SECOND_FACTOR_MANDATORY');
    expect(await operatorRights(helper.session, operator.actor, false)).toBe('OK');
    expect(await turnOff()).toBe('OK');
    expect(await operatorRights(helper.session, operator.actor, true)).toBe('OK');
    expect(await act(operator.session)).toBe(ENROL);
  });

  it('turned off at the very moment of the promotion', async () => {
    const helper = await FactoredOperator.create(t);
    const user = await FactoredOperator.create(t);
    expect(await operatorRights(helper.session, user.actor, false)).toBe('OK');
    const code = user.nextCode();
    const { answers } = await gate.overlap(
      ['audit_log', 'INSERT', "NEW.action = 'second_factor.disabled'"],
      () => post(user.session, `${FACTOR}/disable`, { password: user.actor.password, code }),
      () => operatorRights(helper.session, user.actor, true),
    );
    expect(answers).toEqual(['OK', 'OK']);
    expect(await act(user.session)).toBe(ENROL);
  });
});

describe('a factor that is not there', () => {
  it('an enrolment that was only started, or ran out, does not count', async () => {
    const secret = await begin(bare.session, bare.actor);
    expect(await act()).toBe(ENROL);
    t.clock.advance(ENROLMENT_TTL_MS + 1000);
    expect(await post(bare.session, `${FACTOR}/confirm`, { code: codeOf(secret) })).toBe(
      'SECOND_FACTOR_NOT_STARTED',
    );
    expect(await act()).toBe(ENROL);
    await enrol(bare.session, bare.actor);
    expect(await act()).toBe(PASSED);
  });

  it('turning it off is refused with a recovery code as well, which stays usable', async () => {
    const { session, actor, recoveryCodes } = await FactoredOperator.create(t);
    const [code] = recoveryCodes;
    const { password } = actor;
    expect(await post(session, `${FACTOR}/disable`, { password, code })).toBe(
      'SECOND_FACTOR_MANDATORY',
    );
    expect(await post(session, `${FACTOR}/verify`, { code })).toBe('OK');
  });

  // The guard asks twice: "must enrol?" and then "proven?". No factor means proven for everybody
  // who does not need one, so a reset in between answers "no" and then "yes".
  it('a reset between the two questions of the guard lets nobody through', async () => {
    const helper = await FactoredOperator.create(t);
    const victim = await FactoredOperator.create(t);
    victim.outlive();
    expect((await helper.verify(helper.nextCode())).statusCode).toBe(200);
    expect(await act(victim.session)).toBe(STEP_UP);
    const factors = t.app.get(SecondFactorService);
    const ask = factors.mustEnrol.bind(factors);
    let between: string | null = null;
    vi.spyOn(factors, 'mustEnrol').mockImplementation(async (principal) => {
      const answer = await ask(principal);
      if (principal.userId === victim.actor.userId)
        between = await reset(helper.session, victim.actor);
      return answer;
    });
    const answer = await act(victim.session);
    expect(between).toBe('OK');
    expect([ENROL, STEP_UP]).toContain(answer);
  });

  it('confirmed at the very moment of a reset: no factor, and no session either', async () => {
    const helper = await FactoredOperator.create(t);
    const code = codeOf(await begin(bare.session, bare.actor));
    const { waited, answers } = await gate.overlap(
      ['audit_log', 'INSERT', "NEW.action = 'second_factor.enabled'"],
      () => post(bare.session, `${FACTOR}/confirm`, { code }),
      () => reset(helper.session, bare.actor),
    );
    expect(waited).toBe(true);
    expect(answers).toEqual(['OK', 'OK']);
    expect(await act()).toBe('UNAUTHENTICATED');
    expect(await act(await login(t, bare.actor))).toBe(ENROL);
  });

  it('two operators who reset each other at once can both come back', async () => {
    for (let round = 0; round < 5; round += 1) {
      const one = await FactoredOperator.create(t);
      const other = await FactoredOperator.create(t);
      const answers = await Promise.all([
        reset(one.session, other.actor),
        reset(other.session, one.actor),
      ]);
      expect(answers).toContain('OK');
      for (const answer of answers)
        expect(['OK', 'UNAUTHENTICATED', ENROL, STEP_UP, 'CONCURRENT_CHANGE']).toContain(answer);
      for (const [index, answer] of answers.entries()) {
        if (answer !== 'OK') continue;
        const { actor } = [other, one][index]!;
        const session = await login(t, actor);
        expect(await act(session)).toBe(ENROL);
        await enrol(session, actor);
        expect(await act(session)).toBe(PASSED);
      }
    }
  });
});

it('nobody is locked out: the command line operator enrols and lets the last one back in', async () => {
  const locked = await FactoredOperator.create(t);
  expect(await reset(locked.session, locked.actor)).toBe('SECOND_FACTOR_OWN');

  const email = uniqueEmail('rescue');
  const password = 'a long password for the rescue';
  const { id: userId } = await t.identity.createOperator({ email, password, additional: true });
  const rescuer = { userId, email, password };
  const session = await login(t, rescuer);
  expect(await reset(session, locked.actor)).toBe(ENROL);
  // Also what the very first operator of a new installation does: no workspace, only a password.
  await enrol(session, rescuer);
  expect(await reset(session, locked.actor)).toBe('OK');

  const back = await login(t, locked.actor);
  expect(await act(back)).toBe(ENROL);
  await enrol(back, locked.actor);
  expect(await act(back)).toBe(PASSED);
  expect(await operatorRights(back, rescuer, false)).toBe('OK');
});
