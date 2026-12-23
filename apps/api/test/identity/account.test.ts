// Own account: profile, sessions, password change and reset, and the development mailbox.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevMailDto, SessionDto } from '@muxai/contracts';
import { AccountService } from '../../src/domains/identity/account/account.service.ts';
import { ATTEMPT_POLICIES } from '../../src/domains/identity/auth/attempt-limiter.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  postLogin,
  publicPost,
  randomIp,
  startTestApp,
  tokenOf,
  uniqueEmail,
  type TestApp,
} from './helpers.ts';

const NEW_PASSWORD = 'a-brand-new-password';
const REQUEST = '/api/auth/password-reset/request';
const CONFIRM = '/api/auth/password-reset/confirm';
const MAILBOX = '/api/dev/mailbox';

describe('own account', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp({ env: { MUXAI_MODE: 'demo' } });
  });
  afterAll(async () => {
    await t.app.close();
  });
  afterEach(() => t.clock.reset());

  const operator = async () => login(t, await createUser(t, { isPlatformOperator: true }));
  const mailTo = async (email: string) => {
    await t.app.get(AccountService).flush();
    const mail = (await (await operator()).request('GET', `${MAILBOX}?limit=100`)).json<{ data: DevMailDto[] }>();
    return mail.data.filter((m) => m.to === email);
  };

  it('updates name and locale, without any workspace', async () => {
    const session = await login(t, await createUser(t));
    const res = await session.request('PATCH', '/api/me', { name: 'Sara', locale: 'en', isPlatformOperator: true });
    expect(res.json().data.user).toMatchObject({ name: 'Sara', locale: 'en', isPlatformOperator: false });
    expect((await session.request('PATCH', '/api/me', { locale: 'de' })).statusCode).toBe(400);
  });

  it('lists, revokes one and revokes the other sessions', async () => {
    const actor = await createUser(t);
    const [one, two, three] = [await login(t, actor), await login(t, actor), await login(t, actor)];
    const listed = (await one.request('GET', '/api/me/sessions')).json<{ data: SessionDto[] }>().data;
    expect(listed).toHaveLength(3);
    expect(listed.filter((s) => s.current)).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('tokenHash');

    const twoId = (await two.request('GET', '/api/me/sessions')).json<{ data: SessionDto[] }>().data.find((s) => s.current);
    expect((await one.request('POST', `/api/me/sessions/${twoId?.id}/revoke`)).statusCode).toBe(200);
    expect((await two.request('GET', '/api/me')).statusCode).toBe(401);
    expect((await one.request('POST', `/api/me/sessions/${twoId?.id}/revoke`)).statusCode).toBe(404);

    expect((await one.request('POST', '/api/me/sessions/revoke-others')).json().data).toEqual({ revoked: 1 });
    expect((await three.request('GET', '/api/me')).statusCode).toBe(401);
    expect((await one.request('GET', '/api/me')).statusCode).toBe(200);
  });

  it('changes the password only with the current one, and ends the other sessions', async () => {
    const actor = await createUser(t);
    const [here, elsewhere] = [await login(t, actor), await login(t, actor)];
    const change = (currentPassword: string, newPassword: string) =>
      here.request('POST', '/api/me/password', { currentPassword, newPassword });
    expect((await change('wrong', NEW_PASSWORD)).json().error.code).toBe('WRONG_PASSWORD');
    expect((await change(actor.password, 'short')).statusCode).toBe(400);
    expect((await elsewhere.request('GET', '/api/me')).statusCode).toBe(200);

    expect((await change(actor.password, NEW_PASSWORD)).statusCode).toBe(200);
    expect((await here.request('GET', '/api/me')).statusCode).toBe(200);
    expect((await elsewhere.request('GET', '/api/me')).statusCode).toBe(401);
    expect((await postLogin(t, actor.email, actor.password)).statusCode).toBe(401);
    expect((await postLogin(t, actor.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('limits guesses of the current password', async () => {
    const session = await login(t, await createUser(t));
    const body = { currentPassword: 'wrong', newPassword: NEW_PASSWORD };
    for (let i = 0; i < ATTEMPT_POLICIES.password_change.perSubject; i += 1) {
      expect((await session.request('POST', '/api/me/password', body)).statusCode).toBe(403);
    }
    const blocked = await session.request('POST', '/api/me/password', body);
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('answers reset requests identically for known and unknown emails', async () => {
    const actor = await createUser(t);
    const nobody = uniqueEmail('nobody');
    const known = await publicPost(t, REQUEST, { email: actor.email });
    const unknown = await publicPost(t, REQUEST, { email: nobody });
    expect(known.statusCode).toBe(200);
    expect(known.json()).toEqual({ data: { ok: true, delivery: 'dev_mailbox' } });
    expect(unknown.json()).toEqual(known.json());
    expect(await mailTo(actor.email)).toHaveLength(1);
    expect(await mailTo(nobody)).toHaveLength(0);
  });

  it('resets once, ends every session and voids other links', async () => {
    const actor = await createUser(t);
    const session = await login(t, actor);
    await publicPost(t, REQUEST, { email: actor.email });
    await publicPost(t, REQUEST, { email: actor.email });
    const [first, second] = (await mailTo(actor.email)).map((m) => tokenOf(m.link)) as [string, string];
    const stored = await t.db.passwordResetToken.findMany({ where: { userId: actor.userId } });
    expect(JSON.stringify(stored)).not.toContain(first);

    const confirm = (token: string) => publicPost(t, CONFIRM, { token, password: NEW_PASSWORD });
    const race = await Promise.all([confirm(first), confirm(first)]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect((await confirm(second)).json().error.code).toBe('INVALID_RESET_TOKEN');
    expect((await session.request('GET', '/api/me')).statusCode).toBe(401);
    expect((await postLogin(t, actor.email, NEW_PASSWORD)).statusCode).toBe(200);
    expect(t.logs()).not.toContain(first);
  });

  it('expires reset links after an hour and refuses suspended users', async () => {
    const actor = await createUser(t);
    await publicPost(t, REQUEST, { email: actor.email });
    const token = tokenOf((await mailTo(actor.email))[0]?.link ?? '');
    await t.db.user.update({ where: { id: actor.userId }, data: { status: 'SUSPENDED' } });
    expect((await publicPost(t, CONFIRM, { token, password: NEW_PASSWORD })).statusCode).toBe(400);
    await t.db.user.update({ where: { id: actor.userId }, data: { status: 'ACTIVE' } });
    t.clock.advance(3_600_001);
    expect((await publicPost(t, CONFIRM, { token, password: NEW_PASSWORD })).statusCode).toBe(400);
    expect((await postLogin(t, actor.email, actor.password)).statusCode).toBe(200);
  });

  it('limits reset requests per email and confirmations per address', async () => {
    const email = uniqueEmail();
    for (let i = 0; i < ATTEMPT_POLICIES.password_reset_request.perSubject; i += 1) {
      expect((await publicPost(t, REQUEST, { email })).statusCode).toBe(200);
    }
    expect((await publicPost(t, REQUEST, { email })).statusCode).toBe(429);
    const ip = randomIp();
    const guess = (i: number) => publicPost(t, CONFIRM, { token: `guess-${i}`, password: NEW_PASSWORD }, ip);
    for (let i = 0; i < ATTEMPT_POLICIES.password_reset_confirm.perIp; i += 1) {
      expect((await guess(i)).statusCode).toBe(400);
    }
    expect((await guess(-1)).statusCode).toBe(429);
  });

  it('lets an operator issue a reset link for a user', async () => {
    const actor = await createUser(t);
    const op = await operator();
    const res = await op.request('POST', `/api/admin/users/${actor.userId}/password-reset`);
    expect(res.statusCode).toBe(201);
    const token = tokenOf(res.json().data.resetUrl);
    expect((await publicPost(t, CONFIRM, { token, password: NEW_PASSWORD })).statusCode).toBe(200);
    const issued = { action: 'auth.password_reset_issued', targetId: actor.userId, actorId: op.me.user.id };
    expect(await t.db.auditLogEntry.count({ where: issued })).toBe(1);
  });

  it('shows the mailbox to operators fully, to admins their own messages, to members nothing', async () => {
    const owner = await createUser(t);
    const ws = await createWorkspaceWith(t, owner);
    const colleague = await login(t, await addMember(t, ws, 'ADMIN'));
    const admin = await login(t, owner);
    const email = uniqueEmail();
    const { inviteUrl } = (await admin.request('POST', '/api/workspaces/current/invitations', { email })).json().data;

    const own = (await admin.request('GET', MAILBOX)).json().data;
    expect(own).toMatchObject([{ kind: 'INVITATION', to: email, link: inviteUrl }]);
    expect((await colleague.request('GET', MAILBOX)).json().data).toEqual([]);
    const memberSession = await login(t, await addMember(t, ws));
    expect((await memberSession.request('GET', MAILBOX)).statusCode).toBe(403);
    expect((await (await login(t, await createUser(t))).request('GET', MAILBOX)).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: MAILBOX })).statusCode).toBe(401);
    expect(await mailTo(email)).toHaveLength(1);
  });
});

describe('live mode', () => {
  let t: TestApp;
  beforeAll(async () => {
    // The rule about operators without a second factor has its own tests.
    t = await startTestApp({ env: { MUXAI_MODE: 'live', OPERATOR_SECOND_FACTOR: 'optional' } });
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('has no mailbox and stores no plaintext link, but still hands the link to the admin', async () => {
    const op = await login(t, await createUser(t, { isPlatformOperator: true }));
    expect((await op.request('GET', MAILBOX)).statusCode).toBe(404);

    const owner = await createUser(t);
    await createWorkspaceWith(t, owner);
    const admin = await login(t, owner);
    const email = uniqueEmail();
    const res = await admin.request('POST', '/api/workspaces/current/invitations', { email });
    expect(tokenOf(res.json().data.inviteUrl)).toBeTruthy();
    expect((await op.request('POST', `/api/admin/users/${owner.userId}/password-reset`)).statusCode).toBe(201);
    expect(await t.db.devMail.count({ where: { recipient: { in: [email, owner.email] } } })).toBe(0);
  });

  it('says that a reset request delivers nothing, and creates no token', async () => {
    const actor = await createUser(t);
    const res = await publicPost(t, REQUEST, { email: actor.email });
    expect(res.json().data).toEqual({ ok: true, delivery: 'none' });
    await t.app.get(AccountService).flush();
    expect(await t.db.passwordResetToken.count({ where: { userId: actor.userId } })).toBe(0);
  });
});
