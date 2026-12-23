// A sign-in uses up a code, opens a session and ends the one before: all of it or nothing, whoever
// else signs in, and whatever happens to the person at the same moment.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE } from '@muxai/contracts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  randomIp,
  startTestApp,
  type Actor,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { NOBODYS, WriteFaults } from './faults.ts';
import { Gate } from './overlap.ts';
import { FactoredOperator } from './second-factor.ts';
import { deadlocksOf } from './structure.ts';

let t: TestApp;
let user: FactoredOperator;
let operator: SessionClient;
let gate: Gate;
beforeAll(async () => {
  t = await startTestApp();
  gate = await Gate.open(t.env.DATABASE_URL);
  operator = await login(t, await createUser(t, { isPlatformOperator: true }));
});
beforeEach(async () => {
  t.clock.reset();
  user = await FactoredOperator.create(t);
});
afterAll(async () => {
  await gate.close();
  await t.app.close();
});

const enter = (
  { email, password }: Actor,
  { code, previous, ip }: { code?: string; previous?: string; ip?: string } = {},
) =>
  t.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress: ip ?? randomIp(),
    headers: { origin: t.env.WEB_ORIGIN },
    ...(previous ? { cookies: { [SESSION_COOKIE]: previous } } : {}),
    payload: { email, password, ...(code ? { code } : {}) },
  });
type Answer = Awaited<ReturnType<typeof enter>>;
const tokenOf = (res: Answer) => res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '';
const codeOf = (res: { json: () => unknown }) =>
  (res.json() as { error?: { code: string } }).error?.code ?? 'ok';
/** 200 for a live session. */
const alive = async (token: string) =>
  (await t.app.inject({ method: 'GET', url: '/api/me', cookies: { [SESSION_COOKIE]: token } }))
    .statusCode;
const of = async ({ userId }: Actor) => ({
  live: await t.db.session.count({ where: { userId, revokedAt: null } }),
  logins: await t.db.auditLogEntry.count({ where: { actorId: userId, action: 'auth.login' } }),
  codesLeft: await t.db.recoveryCode.count({ where: { userId, usedAt: null } }),
  codesTold: await t.db.auditLogEntry.count({
    where: { targetId: userId, action: 'second_factor.recovery_code_used' },
  }),
});

describe('a conflict at any write of a sign-in', () => {
  let faults: WriteFaults;
  beforeAll(async () => {
    const ignored = NOBODYS.filter((name) => name !== 'sessions');
    faults = await WriteFaults.open(t.env.DATABASE_URL, ignored);
  });
  afterAll(() => faults.close());

  it.each(['no second factor', 'a code of the device', 'a recovery code'])(
    'with %s changes nothing, and the repeat works with the same code',
    async (what) => {
      const plain = what === 'no second factor';
      const actor = plain ? await createUser(t) : user.actor;
      if (plain) await createWorkspaceWith(t, actor);
      const previous = plain
        ? (await login(t, actor)).token
        : (await user.open(user.nextCode())).token;
      const code = plain
        ? {}
        : { code: what === 'a recovery code' ? user.recoveryCodes[0]! : user.nextCode() };
      const before = await of(actor);
      let writes = 0;
      for (let nth = 1; ; nth += 1) {
        const { result, failedAt, committed } = await faults.during(nth, () =>
          enter(actor, { ...code, previous }),
        );
        if (failedAt === null) {
          expect(result.statusCode, result.body).toBe(200);
          expect([await alive(previous), await alive(tokenOf(result))]).toEqual([401, 200]);
          break;
        }
        writes = nth;
        expect([codeOf(result), tokenOf(result), committed], failedAt).toEqual([
          'CONCURRENT_CHANGE',
          '',
          [],
        ]);
        expect(await alive(previous)).toBe(200);
        expect(await of(actor)).toEqual(before);
      }
      // The session before, the new one, the audit entry, and what uses up the code.
      expect(writes).toBe({ 'no second factor': 3, 'a code of the device': 4 }[what] ?? 5);
      const spent = what === 'a recovery code' ? 1 : 0;
      expect(await of(actor)).toEqual({
        live: before.live,
        logins: before.logins + 1,
        codesLeft: before.codesLeft - spent,
        codesTold: before.codesTold + spent,
      });
      // Once more with the same code.
      if (!plain) expect(codeOf(await enter(actor, code))).toBe('SECOND_FACTOR_INVALID');
    },
  );
});

describe('one code', () => {
  it.each(['device', 'recovery'])(
    'of the %s in many sign-ins at once opens one session',
    async (what) => {
      for (let round = 0; round < 8; round += 1) {
        const code = what === 'device' ? user.nextCode() : user.recoveryCodes[round]!;
        const before = await of(user.actor);
        const answers = await Promise.all(
          Array.from({ length: 6 }, () => enter(user.actor, { code })),
        );
        expect(answers.map(codeOf).sort(), `round ${round}`).toEqual([
          ...Array<string>(5).fill('SECOND_FACTOR_INVALID'),
          'ok',
        ]);
        const after = await of(user.actor);
        expect([after.live - before.live, after.logins - before.logins]).toEqual([1, 1]);
        expect(before.codesLeft - after.codesLeft).toBe(what === 'device' ? 0 : 1);
      }
    },
  );

  it('is waited for: the second sign-in sees that the first one took it', async () => {
    for (const code of [user.nextCode(), user.recoveryCodes[0]!]) {
      const { waited, answers } = await gate.overlap(
        ['sessions', 'INSERT', `NEW.user_id = '${user.actor.userId}'`],
        () => enter(user.actor, { code }),
        () => enter(user.actor, { code }),
      );
      expect([waited, ...answers.map(codeOf)]).toEqual([true, 'ok', 'SECOND_FACTOR_INVALID']);
    }
  });

  it('that is wrong counts, is written down, and is throttled, whatever is rolled back', async () => {
    const ip = randomIp();
    const { userId } = user.actor;
    const failures = () =>
      t.db.auditLogEntry.count({
        where: { OR: [{ actorId: userId }, { targetId: userId }], action: 'auth.login_failed' },
      });
    const [before, books] = [await failures(), await of(user.actor)];
    for (let i = 0; i < 10; i += 1)
      expect(codeOf(await enter(user.actor, { code: 'aaaa-aaaa-aaaa-aaaa', ip }))).toBe(
        'SECOND_FACTOR_INVALID',
      );
    expect(await failures()).toBe(before + 10);
    expect(await of(user.actor)).toEqual(books);
    const late = await enter(user.actor, { code: user.nextCode() });
    expect([late.statusCode, codeOf(late)]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    expect(await of(user.actor)).toEqual(books);
  });
});

describe('at the moment of a sign-in with a session before it', () => {
  const during = async (
    actor: Actor,
    code: string | undefined,
    previous: string,
    second: () => Promise<{ statusCode: number }>,
  ) => {
    const before = await deadlocksOf(t.db);
    const { answers } = await gate.overlap(
      ['sessions', 'INSERT', `NEW.user_id = '${actor.userId}'`],
      () => enter(actor, { ...(code ? { code } : {}), previous }),
      second,
    );
    return {
      signIn: answers[0].statusCode,
      other: answers[1].statusCode,
      deadlocks: (await deadlocksOf(t.db)) - before,
      token: tokenOf(answers[0]),
    };
  };

  it('an operator resets the second factor: both are answered, and the reset wins', async () => {
    const { token } = await user.open(user.nextCode());
    const { token: opened, ...seen } = await during(user.actor, user.nextCode(), token, () =>
      operator.request('POST', `/api/admin/users/${user.actor.userId}/second-factor/reset`),
    );
    expect(seen).toEqual({ signIn: 200, other: 200, deadlocks: 0 });
    expect(await alive(opened)).toBe(401);
  });

  it('its owner replaces the recovery codes in another session', async () => {
    const { token } = await user.open(user.nextCode());
    const code = user.nextCode();
    const { token: _, ...seen } = await during(user.actor, code, token, () =>
      user.session.request('POST', '/api/me/second-factor/recovery-codes', {
        code: user.recoveryCodes[0]!,
      }),
    );
    expect(seen).toEqual({ signIn: 200, other: 200, deadlocks: 0 });
  });

  it('an admin suspends the member', async () => {
    const owner = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, owner);
    const admin = await login(t, owner);
    const member = await addMember(t, workspaceId);
    const { token } = await login(t, member);
    const { token: opened, ...seen } = await during(member, undefined, token, () =>
      admin.request('POST', `/api/workspaces/current/members/${member.userId}/suspend`),
    );
    expect(seen).toEqual({ signIn: 200, other: 200, deadlocks: 0 });
    // Signed in, but without a workspace he is suspended in.
    const session = await t.db.session.findFirstOrThrow({
      where: { userId: member.userId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    expect([await alive(opened), session.activeWorkspaceId]).toEqual([200, null]);
  });

  it('the account of a member is deleted: no session is left', async () => {
    const workspaceId = await createWorkspaceWith(t, await createUser(t));
    const actor = await addMember(t, workspaceId);
    const { token } = await login(t, actor);
    const { email, userId } = actor;
    const { token: opened, ...seen } = await during(actor, undefined, token, () =>
      operator.request('POST', `/api/admin/users/${userId}/delete`, { confirmEmail: email }),
    );
    expect(seen).toEqual({ signIn: 200, other: 200, deadlocks: 0 });
    expect(await alive(opened)).toBe(401);
  });

  it('another member of the workspace does not wait', async () => {
    const workspaceId = await createWorkspaceWith(t, await createUser(t));
    const [one, two] = [await addMember(t, workspaceId), await addMember(t, workspaceId)];
    const { waited, answers } = await gate.overlap(
      ['sessions', 'INSERT', `NEW.user_id = '${one.userId}'`],
      () => enter(one),
      () => enter(two),
    );
    expect([waited, ...answers.map((res) => res.statusCode)]).toEqual([false, 200, 200]);
  });
});

describe('a sign-in that comes a moment later', () => {
  const after = async (
    actor: Actor,
    [table, event, when]: [string, string, string],
    first: () => Promise<{ statusCode: number }>,
    code?: string,
    previous?: string,
  ) => {
    const before = await deadlocksOf(t.db);
    const { waited, answers } = await gate.overlap([table, event, when], first, () =>
      enter(actor, { ...(code ? { code } : {}), ...(previous ? { previous } : {}) }),
    );
    expect([waited, answers[0].statusCode, (await deadlocksOf(t.db)) - before]).toEqual([
      true,
      200,
      0,
    ]);
    return answers[1];
  };

  it('than a suspension has no session in that workspace', async () => {
    const owner = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, owner);
    const admin = await login(t, owner);
    const member = await addMember(t, workspaceId);
    const { token } = await login(t, member);
    const res = await after(
      member,
      ['memberships', 'UPDATE', `OLD.user_id = '${member.userId}'`],
      () => admin.request('POST', `/api/workspaces/current/members/${member.userId}/suspend`),
      undefined,
      token,
    );
    expect(res.statusCode).toBe(200);
    const sessions = await t.db.session.findMany({
      where: { userId: member.userId, revokedAt: null },
    });
    expect(sessions.map((session) => session.activeWorkspaceId)).toEqual([null]);
  });

  it('than the deletion of the account is refused', async () => {
    const actor = await addMember(t, await createWorkspaceWith(t, await createUser(t)));
    const { token } = await login(t, actor);
    const res = await after(
      actor,
      ['users', 'UPDATE', `OLD.id = '${actor.userId}'`],
      () =>
        operator.request('POST', `/api/admin/users/${actor.userId}/delete`, {
          confirmEmail: actor.email,
        }),
      undefined,
      token,
    );
    expect([codeOf(res), tokenOf(res)]).toEqual(['INVALID_CREDENTIALS', '']);
  });

  it('than the reset of the second factor does not use up a code', async () => {
    const { userId } = user.actor;
    const res = await after(
      user.actor,
      ['audit_log', 'INSERT', `NEW.action = 'second_factor.reset'`],
      () => operator.request('POST', `/api/admin/users/${userId}/second-factor/reset`),
      user.nextCode(),
    );
    expect(codeOf(res)).toBe('SECOND_FACTOR_INVALID');
    expect((await enter(user.actor)).statusCode).toBe(200);
  });
});

it.each(['the switch first', 'the suspension first'])(
  'a switch into a workspace that suspends the member, %s: no deadlock and no way in',
  async (order) => {
    const owner = await createUser(t);
    const target = await createWorkspaceWith(t, owner);
    const admin = await login(t, owner);
    const member = await addMember(t, await createWorkspaceWith(t, await createUser(t)));
    const session = await login(t, member);
    await t.identity.ensureMembership({
      workspaceId: target,
      userId: member.userId,
      role: 'MEMBER',
    });
    const enterIt = () =>
      session.request('POST', '/api/me/active-workspace', { workspaceId: target });
    const suspend = () =>
      admin.request('POST', `/api/workspaces/current/members/${member.userId}/suspend`);
    const before = await deadlocksOf(t.db);
    const of = `OLD.user_id = '${member.userId}'`;
    const { waited, answers } =
      order === 'the switch first'
        ? await gate.overlap(['sessions', 'UPDATE', of], enterIt, suspend)
        : await gate.overlap(['memberships', 'UPDATE', of], suspend, enterIt);
    const suspended = answers[order === 'the switch first' ? 1 : 0];
    expect([waited, suspended.statusCode, (await deadlocksOf(t.db)) - before]).toEqual([
      true,
      200,
      0,
    ]);
    const inside = await session.request('GET', '/api/workspaces/current');
    expect(inside.statusCode, inside.body).toBeGreaterThanOrEqual(400);
  },
);
