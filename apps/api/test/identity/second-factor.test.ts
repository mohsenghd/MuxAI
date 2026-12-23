// H3: TOTP with recovery codes: enrolment, sign-in, step-up, recovery, reset, audit.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SESSION_COOKIE,
  type MeResponse,
  type RecoveryCodesDto,
  type SecondFactorDto,
  type SecondFactorEnrolmentDto,
} from '@muxai/contracts';
import { base32, matchTotp, totpCode, totpStep } from '../../src/common/security/totp.ts';
import { ATTEMPT_POLICIES } from '../../src/domains/identity/auth/attempt-limiter.ts';
import { ENROLMENT_TTL_MS, PROOF_TTL_MS, RECOVERY_CODES } from '../../src/domains/identity/auth/second-factor.service.ts';
import { createUser, decode32, login, publicPost, SessionClient, startTestApp, type Actor, type TestApp } from './helpers.ts';

const BASE = '/api/me/second-factor';
const STEP = 30_000;

describe('TOTP', () => {
  it('matches the vectors of RFC 6238 and RFC 4648', () => {
    const secret = Buffer.from('12345678901234567890');
    // The RFC prints eight digits; six digits are the last six of them.
    for (const [seconds, code] of [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ] as const)
      expect(totpCode(secret, totpStep(new Date(seconds * 1000)))).toBe(code.slice(2));
    expect(base32(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(decode32(base32(secret))).toEqual(secret);
  });

  it('allows one step of clock difference and no used step', () => {
    const secret = Buffer.from('12345678901234567890');
    const now = new Date(1_800_000_000_000);
    const step = totpStep(now);
    const accepts = (s: number, after = 0) => matchTotp(secret, totpCode(secret, s), now, after);
    expect([step - 2, step - 1, step, step + 1, step + 2].map((s) => accepts(s))).toEqual([
      null, step - 1, step, step + 1, null,
    ]);
    expect(accepts(step, step)).toBeNull();
    expect(accepts(step + 1, step)).toBe(step + 1);
  });
});

describe('second factor', () => {
  let t: TestApp;
  let operator: Actor;
  let session: SessionClient;
  let secret: Buffer;
  let codes: string[];
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });

  /** A code that has not been used: every call is one step later. */
  const code = () => {
    t.clock.advance(STEP);
    return totpCode(secret, totpStep(t.clock.now()));
  };
  const signIn = (actor: Actor, given?: string) =>
    publicPost(t, '/api/auth/login', { email: actor.email, password: actor.password, ...(given ? { code: given } : {}) });
  const open = async (actor: Actor, given: string) => {
    const res = await signIn(actor, given);
    expect(res.statusCode, res.body).toBe(200);
    const token = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '';
    return new SessionClient(t, token, res.json<{ data: MeResponse }>().data);
  };
  const post = async <T>(client: SessionClient, path: string, body: object, status = 200): Promise<T> => {
    const res = await client.request('POST', path.startsWith('/api') ? path : `${BASE}/${path}`, body);
    expect(res.statusCode, `${path}: ${res.body}`).toBe(status);
    return (status === 200 ? res.json().data : res.json().error.code) as T;
  };
  const state = async (client = session) =>
    (await client.request('GET', BASE)).json<{ data: SecondFactorDto }>().data;
  const enrol = async (client: SessionClient, actor: Actor) => {
    const begun = await post<SecondFactorEnrolmentDto>(client, 'enrolment', { password: actor.password });
    secret = decode32(begun.secret);
    return begun;
  };

  beforeEach(async () => {
    t.clock.reset();
    operator = await createUser(t, { isPlatformOperator: true });
    session = await login(t, operator);
    await enrol(session, operator);
    codes = (await post<RecoveryCodesDto>(session, 'confirm', { code: code() })).recoveryCodes;
  });

  it('is off by default and changes nothing then', async () => {
    const actor = await createUser(t, { isPlatformOperator: true });
    const client = await login(t, actor);
    expect(await state(client)).toEqual({ enabled: false, enabledAt: null, recoveryCodesLeft: 0, provenUntil: null });
    const other = await createUser(t);
    await post(client, `/api/admin/users/${other.userId}/operator`, { enabled: true });
    expect(await post(client, 'verify', { code: '123456' }, 409)).toBe('SECOND_FACTOR_NOT_ENABLED');
  });

  it('needs the password and a correct code to be turned on, and then ends the other sessions', async () => {
    const actor = await createUser(t);
    const [here, elsewhere] = [await login(t, actor), await login(t, actor)];
    expect(await post(here, 'enrolment', { password: 'wrong' }, 403)).toBe('WRONG_PASSWORD');
    expect(await post(here, 'confirm', { code: '000000' }, 409)).toBe('SECOND_FACTOR_NOT_STARTED');
    const begun = await enrol(here, actor);
    expect(new URL(begun.otpauthUrl).searchParams.get('secret')).toBe(begun.secret);
    expect(await post(here, 'confirm', { code: '000000' }, 403)).toBe('SECOND_FACTOR_INVALID');
    // An unconfirmed enrolment has no effect.
    expect((await state(here)).enabled).toBe(false);
    expect((await signIn(actor)).statusCode).toBe(200);

    // Late: the secret has been on a screen for too long.
    t.clock.advance(ENROLMENT_TTL_MS + 1000);
    expect(await post(here, 'confirm', { code: code() }, 409)).toBe('SECOND_FACTOR_NOT_STARTED');
    await enrol(here, actor);
    const { recoveryCodes } = await post<RecoveryCodesDto>(here, 'confirm', { code: code() });
    expect(new Set(recoveryCodes).size).toBe(RECOVERY_CODES);
    expect(await state(here)).toMatchObject({ enabled: true, recoveryCodesLeft: RECOVERY_CODES });
    expect((await elsewhere.request('GET', '/api/me')).statusCode).toBe(401);
    expect(await post(here, 'enrolment', { password: actor.password }, 409)).toBe('SECOND_FACTOR_ENABLED');
  });

  it('signs in only with a fresh code, and says nothing about it for a wrong password', async () => {
    const wrong = await publicPost(t, '/api/auth/login', { email: operator.email, password: 'x', code: code() });
    expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');
    const missing = await signIn(operator);
    expect([missing.statusCode, missing.json().error.code]).toEqual([401, 'SECOND_FACTOR_REQUIRED']);
    expect(missing.cookies).toEqual([]);
    const bad = await signIn(operator, '000000');
    expect([bad.statusCode, bad.json().error.code]).toEqual([401, 'SECOND_FACTOR_INVALID']);

    const once = code();
    const both = await Promise.all([signIn(operator, once), signIn(operator, once)]);
    expect(both.map((res) => res.statusCode).sort()).toEqual([200, 401]);
    expect((await signIn(operator, once)).statusCode).toBe(401);
    const failures = await t.db.auditLogEntry.count({
      where: { targetId: operator.userId, action: 'auth.login_failed', metadata: { path: ['reason'], equals: 'invalid_second_factor' } },
    });
    expect(failures).toBe(3);
  });

  it('limits guesses of the code', async () => {
    const { perSubject } = ATTEMPT_POLICIES.second_factor;
    for (let i = 0; i < perSubject; i += 1) expect((await signIn(operator, '000000')).statusCode).toBe(401);
    expect((await signIn(operator, code())).statusCode).toBe(429);
  });

  it('accepts every recovery code once, however it is typed', async () => {
    const [first = '', second = ''] = codes;
    await open(operator, first.toUpperCase().replaceAll('-', ' '));
    expect((await signIn(operator, first)).statusCode).toBe(401);
    expect((await state()).recoveryCodesLeft).toBe(RECOVERY_CODES - 1);
    const fresh = await post<RecoveryCodesDto>(session, 'recovery-codes', { code: code() });
    expect((await signIn(operator, second)).statusCode).toBe(401);
    await open(operator, fresh.recoveryCodes[0] ?? '');
    const used = await t.db.auditLogEntry.count({
      where: { actorId: operator.userId, action: 'second_factor.recovery_code_used' },
    });
    expect(used).toBe(2);
  });

  it('does not use up a recovery code when the session cannot be opened', async () => {
    const [unused = ''] = codes;
    const left = (await state()).recoveryCodesLeft;
    // The database ends the transaction as the victim of a deadlock, at the write of the session.
    await t.db.$executeRawUnsafe(`CREATE FUNCTION orion_no_session() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`);
    try {
      await t.db.$executeRawUnsafe(`CREATE TRIGGER orion_no_session BEFORE INSERT ON sessions FOR EACH ROW
        WHEN (NEW.user_id = '${operator.userId}') EXECUTE FUNCTION orion_no_session()`);
      const res = await signIn(operator, unused);
      expect([res.statusCode, res.json().error.code]).toEqual([409, 'CONCURRENT_CHANGE']);
    } finally {
      await t.db.$executeRawUnsafe('DROP FUNCTION orion_no_session() CASCADE');
    }
    expect((await state()).recoveryCodesLeft).toBe(left);
    await open(operator, unused);
    expect((await state()).recoveryCodesLeft).toBe(left - 1);
  });

  it('asks for a recent proof before sensitive actions, and only in this session', async () => {
    const target = await createUser(t);
    const grant = `/api/admin/users/${target.userId}/operator`;
    const reset = `/api/admin/users/${target.userId}/password-reset`;
    const other = await open(operator, code());
    t.clock.advance(PROOF_TTL_MS + 1000);
    expect((await state()).provenUntil).toBeNull();
    for (const path of [grant, reset])
      expect(await post(session, path, { enabled: true }, 403)).toBe('SECOND_FACTOR_STEP_UP');
    // Anything but a clear "off" counts as switching on; taking rights away works at once.
    expect(await post(session, grant, {}, 403)).toBe('SECOND_FACTOR_STEP_UP');
    await post(session, grant, { enabled: false });
    expect((await session.request('GET', '/api/admin/users')).statusCode).toBe(200);

    expect(await post(session, 'verify', { code: '000000' }, 403)).toBe('SECOND_FACTOR_INVALID');
    expect((await post<SecondFactorDto>(session, 'verify', { code: code() })).provenUntil).not.toBeNull();
    await post(session, grant, { enabled: true });
    expect(await post(other, grant, { enabled: true }, 403)).toBe('SECOND_FACTOR_STEP_UP');
  });

  it('is turned off only with password and code', async () => {
    const { password } = operator;
    expect(await post(session, 'disable', { password: 'wrong', code: code() }, 403)).toBe('WRONG_PASSWORD');
    expect(await post(session, 'disable', { password, code: '000000' }, 403)).toBe('SECOND_FACTOR_INVALID');
    expect((await post<SecondFactorDto>(session, 'disable', { password, code: code() })).enabled).toBe(false);
    expect((await signIn(operator)).statusCode).toBe(200);
    expect(await t.db.recoveryCode.count({ where: { userId: operator.userId } })).toBe(0);
  });

  it('is reset by another operator, who needs their own proof', async () => {
    const path = `/api/admin/users/${operator.userId}/second-factor/reset`;
    expect(await post(session, path, {}, 409)).toBe('SECOND_FACTOR_OWN');
    const helper = await login(t, await createUser(t, { isPlatformOperator: true }));
    const user = (await helper.request('GET', `/api/admin/users?search=${operator.userId}`)).json().data[0];
    expect(user.secondFactorEnabled).toBe(true);
    expect(await post<object>(helper, path, {})).toMatchObject({ secondFactorEnabled: false });
    expect(await post(helper, path, {}, 409)).toBe('SECOND_FACTOR_NOT_ENABLED');
    expect((await session.request('GET', '/api/me')).statusCode).toBe(401);
    expect((await signIn(operator)).statusCode).toBe(200);
    const member = await login(t, await createUser(t));
    expect(await post(member, path, {}, 403)).toBe('FORBIDDEN');
  });

  it('a password reset does not get around it', async () => {
    const helper = await login(t, await createUser(t, { isPlatformOperator: true }));
    const link = await helper.request('POST', `/api/admin/users/${operator.userId}/password-reset`);
    const token = new URL(link.json().data.resetUrl).hash.replace('#token=', '');
    const password = 'another-long-password';
    expect((await publicPost(t, '/api/auth/password-reset/confirm', { token, password })).statusCode).toBe(200);
    expect((await signIn({ ...operator, password })).json().error.code).toBe('SECOND_FACTOR_REQUIRED');
  });

  it('stores secrets encrypted and codes hashed, and leaves a trail without either', async () => {
    const { userId } = operator;
    const row = await t.db.secondFactor.findUniqueOrThrow({ where: { userId } });
    const blob = Buffer.from(row.encryptedSecret);
    for (const plain of [secret, Buffer.from(secret.toString('base64')), Buffer.from(base32(secret))])
      expect(blob.includes(plain)).toBe(false);
    const stored = await t.db.recoveryCode.findMany({ where: { userId } });
    expect(stored.every((r) => /^[0-9a-f]{64}$/.test(r.codeHash))).toBe(true);
    const audit = await t.db.auditLogEntry.findMany({ where: { actorId: userId }, orderBy: { occurredAt: 'asc' } });
    expect(audit.map((entry) => entry.action)).toEqual([
      'auth.login',
      'second_factor.enrolment_started',
      'second_factor.enabled',
    ]);
    const trail = JSON.stringify(audit) + t.logs();
    for (const value of [base32(secret), ...codes]) expect(trail).not.toContain(value);
  });

  it('goes with a deleted account', async () => {
    const { userId, password } = operator;
    await createUser(t, { isPlatformOperator: true });
    await post(session, '/api/me/delete', { password });
    expect(await t.db.secondFactor.count({ where: { userId } })).toBe(0);
    expect(await t.db.recoveryCode.count({ where: { userId } })).toBe(0);
  });
});
