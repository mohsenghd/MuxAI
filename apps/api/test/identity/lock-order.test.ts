// The lock order of `identity/database.ts` for the paths that write a session or end them: an
// account that is deleted at the same moment waits for them and never loses to them.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { CreatedPasswordReset } from '@muxai/contracts';
import { Gate } from '../supply/adversarial/overlap.ts';
import { deadlocksOf } from '../supply/adversarial/structure.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  publicPost,
  startTestApp,
  tokenOf,
  type Actor,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

let t: TestApp;
let gate: Gate;
let operator: SessionClient;
let actor: Actor;
beforeAll(async () => {
  t = await startTestApp();
  gate = await Gate.open(t.env.DATABASE_URL);
  operator = await login(t, await createUser(t, { isPlatformOperator: true }));
});
afterAll(async () => {
  await gate.close();
  await t.app.close();
});

const newMember = async () => {
  const workspaceId = await createWorkspaceWith(t, await createUser(t));
  actor = await addMember(t, workspaceId);
  return workspaceId;
};

/** Deletes the account while the other request stands at its first write. */
const deletedDuring = async (table: string, request: () => Promise<{ statusCode: number }>) => {
  const before = await deadlocksOf(t.db);
  const { userId, email } = actor;
  const { waited, answers } = await gate.overlap([table, 'UPDATE', `OLD.user_id = '${userId}'`], request, () =>
    operator.request('POST', `/api/admin/users/${userId}/delete`, { confirmEmail: email }),
  );
  expect([waited, answers[1].statusCode, (await deadlocksOf(t.db)) - before]).toEqual([true, 200, 0]);
  expect(await t.db.session.count({ where: { userId } })).toBe(0);
  return answers[0].statusCode;
};

it('a password reset', async () => {
  await newMember();
  const res = await operator.request('POST', `/api/admin/users/${actor.userId}/password-reset`);
  const { resetUrl } = res.json<{ data: CreatedPasswordReset }>().data;
  const reset = { token: tokenOf(resetUrl), password: 'a-new-password-1' };
  expect(
    await deletedDuring('password_reset_tokens', () => publicPost(t, '/api/auth/password-reset/confirm', reset)),
  ).toBe(200);
});

it('a switch to another workspace', async () => {
  const first = await newMember();
  const second = await createWorkspaceWith(t, await createUser(t));
  await t.identity.ensureMembership({ workspaceId: second, userId: actor.userId, role: 'MEMBER' });
  const session = await login(t, actor);
  const workspaceId = session.me.activeWorkspaceId === first ? second : first;
  // The answer is read after the transaction, when the account may be gone.
  expect([200, 401]).toContain(
    await deletedDuring('sessions', () => session.request('POST', '/api/me/active-workspace', { workspaceId })),
  );
});

it('a sign-in with a password that is replaced meanwhile opens nothing', async () => {
  await newMember();
  const session = await login(t, actor);
  const { userId, email, password } = actor;
  const { waited, answers } = await gate.overlap(
    ['users', 'UPDATE', `OLD.id = '${userId}'`],
    () => session.request('POST', '/api/me/password', { currentPassword: password, newPassword: 'a-new-password-1' }),
    () => publicPost(t, '/api/auth/login', { email, password }),
  );
  expect([waited, ...answers.map((a) => a.statusCode)]).toEqual([true, 200, 401]);
  expect(await t.db.session.count({ where: { userId, revokedAt: null } })).toBe(1);
});
