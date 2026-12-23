// Every write of the identity domain on a pool of one connection: inside a transaction nothing may
// ask for a second one.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EVENT_BUS,
  SESSION_COOKIE,
  type CreatedApiKeyDto,
  type CreatedInvitation,
  type CreatedPasswordReset,
  type MeResponse,
  type RecoveryCodesDto,
  type SecondFactorEnrolmentDto,
} from '@muxai/contracts';
import type { InProcessEventBus } from '../../src/common/events/in-process-event-bus.ts';
import { totpCode, totpStep } from '../../src/common/security/totp.ts';
import { AccountController } from '../../src/domains/identity/account/account.controller.ts';
import { AdminIdentityController } from '../../src/domains/identity/admin/admin.controller.ts';
import { ApiKeyController } from '../../src/domains/identity/api-keys/api-key.controller.ts';
import { ApiKeyVerifier } from '../../src/domains/identity/api-keys/api-key-verifier.ts';
import { AuthController } from '../../src/domains/identity/auth/auth.controller.ts';
import { SecondFactorController } from '../../src/domains/identity/auth/second-factor.controller.ts';
import {
  AccountDeletionController,
  AdminDeletionController,
  WorkspaceDeletionController,
} from '../../src/domains/identity/deletion/deletion.controller.ts';
import { IdentityPurgeJob } from '../../src/domains/identity/jobs/purge.job.ts';
import { NotificationController } from '../../src/domains/identity/notifications/notification.controller.ts';
import { PublicIdentityController } from '../../src/domains/identity/public/public.controller.ts';
import { ResellerCustomerController } from '../../src/domains/identity/workspaces/reseller.controller.ts';
import { WorkspaceAdminController, WorkspaceController } from '../../src/domains/identity/workspaces/workspace.controller.ts';
import { unservedWrites } from '../single-connection.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  decode32,
  login,
  publicPost,
  SessionClient,
  startTestApp,
  tokenOf,
  uniqueEmail,
  type Actor,
  type TestApp,
} from './helpers.ts';

const WS = '/api/workspaces/current';
const CONTROLLERS = [
  AccountController,
  AccountDeletionController,
  AdminDeletionController,
  AdminIdentityController,
  ApiKeyController,
  AuthController,
  NotificationController,
  PublicIdentityController,
  ResellerCustomerController,
  SecondFactorController,
  WorkspaceAdminController,
  WorkspaceController,
  WorkspaceDeletionController,
].map(({ name }) => name);

type Response = Awaited<ReturnType<SessionClient['request']>>;
const dataOf = <T>(res: Response, what: string): T => {
  expect([200, 201], `${what}: ${res.body}`).toContain(res.statusCode);
  return res.json<{ data: T }>().data;
};
const ok = async <T>(
  client: SessionClient,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: object,
): Promise<T> => dataOf(await client.request(method, url, body), `${method} ${url}`);

describe('identity on a single database connection', () => {
  let t: TestApp;
  let op: SessionClient;
  beforeAll(async () => {
    t = await startTestApp({ env: { MUXAI_MODE: 'demo' }, singleConnection: true });
    op = await login(t, await createUser(t, { isPlatformOperator: true }));
  });
  afterAll(async () => {
    await t.app.close();
  });
  const post = async <T>(url: string, body: object) => dataOf<T>(await publicPost(t, url, body), url);
  /** In a browser that is signed in already: the session before ends in the same transaction. */
  const signIn = async ({ email, password }: Actor, code: { code?: string }, before: SessionClient) => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: t.env.WEB_ORIGIN },
      cookies: { [SESSION_COOKIE]: before.token },
      payload: { email, password, ...code },
    });
    const me = dataOf<MeResponse>(res, 'login');
    expect((await before.request('GET', '/api/me')).statusCode).toBe(401);
    return new SessionClient(t, res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '', me);
  };
  const setup = async () => {
    const owner = await createUser(t);
    const id = await createWorkspaceWith(t, owner);
    const admin = await login(t, owner);
    return { owner, id, admin, name: (await ok<{ name: string }>(admin, 'GET', WS)).name };
  };
  const newWorkspace = (extra: object = {}) =>
    ok<{ workspace: { id: string }; adminInvitation: CreatedInvitation }>(op, 'POST', '/api/admin/workspaces', {
      name: 'Workspace',
      adminEmail: uniqueEmail(),
      isReseller: false,
      ...extra,
    });
  const accept = (invitation: CreatedInvitation) =>
    post('/api/public/invitations/accept', {
      token: tokenOf(invitation.inviteUrl),
      name: 'New Person',
      password: 'a-new-password-1',
    });

  it('account, sessions, password', async () => {
    const { owner, admin } = await setup();
    const elsewhere = await login(t, owner);
    await ok(admin, 'PATCH', '/api/me', { name: 'Renamed' });
    const sessions = await ok<{ id: string; current: boolean }[]>(admin, 'GET', '/api/me/sessions');
    await ok(admin, 'POST', `/api/me/sessions/${sessions.find((s) => !s.current)?.id}/revoke`);
    expect((await elsewhere.request('GET', '/api/me')).statusCode).toBe(401);
    await login(t, owner);
    await signIn(owner, {}, await login(t, owner));
    await ok(admin, 'POST', '/api/me/sessions/revoke-others');
    await ok(admin, 'POST', '/api/me/password', { currentPassword: owner.password, newPassword: 'another-password-1' });
    await post('/api/auth/password-reset/request', { email: owner.email });
    const reset = await ok<CreatedPasswordReset>(op, 'POST', `/api/admin/users/${owner.userId}/password-reset`);
    const password = 'a-third-password-1';
    await post('/api/auth/password-reset/confirm', { token: tokenOf(reset.resetUrl), password });
    const again = await login(t, { ...owner, password });
    await ok(again, 'POST', '/api/auth/logout');
  });

  it('second factor', async () => {
    const actor = await createUser(t, { isPlatformOperator: true });
    let session = await login(t, actor);
    const base = '/api/me/second-factor';
    const enrol = () =>
      ok<SecondFactorEnrolmentDto>(session, 'POST', `${base}/enrolment`, { password: actor.password });
    let begun = await enrol();
    const code = () => {
      t.clock.advance(30_000);
      return totpCode(decode32(begun.secret), totpStep(t.clock.now()));
    };
    await ok(session, 'POST', `${base}/confirm`, { code: code() });
    const res = await publicPost(t, '/api/auth/login', { email: actor.email, password: actor.password, code: code() });
    const me = dataOf<MeResponse>(res, 'login with a code');
    session = new SessionClient(t, res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '', me);
    await ok(session, 'POST', `${base}/verify`, { code: code() });
    const { recoveryCodes } = await ok<RecoveryCodesDto>(session, 'POST', `${base}/recovery-codes`, { code: code() });
    session = await signIn(actor, { code: recoveryCodes[0]! }, session);
    await ok(session, 'POST', `${base}/disable`, { password: actor.password, code: code() });
    begun = await enrol();
    await ok(session, 'POST', `${base}/confirm`, { code: code() });
    await ok(op, 'POST', `/api/admin/users/${actor.userId}/second-factor/reset`);
  });

  it('workspace, members, invitations, API keys', async () => {
    const { id, admin } = await setup();
    await ok(admin, 'PATCH', WS, { name: 'Renamed' });
    const member = await addMember(t, id);
    await ok(admin, 'PATCH', `${WS}/members/${member.userId}`, { allowedModels: ['model-a'] });
    await ok(admin, 'POST', `${WS}/members/${member.userId}/suspend`);
    await ok(admin, 'POST', `${WS}/members/${member.userId}/reactivate`);

    const invite = (email = uniqueEmail()) => ok<CreatedInvitation>(admin, 'POST', `${WS}/invitations`, { email });
    const { invitation } = await invite();
    const resent = await ok<CreatedInvitation>(admin, 'POST', `${WS}/invitations/${invitation.id}/resend`);
    await post('/api/public/invitations/preview', { token: tokenOf(resent.inviteUrl) });
    await accept(resent);
    await ok(admin, 'POST', `${WS}/invitations/${(await invite()).invitation.id}/revoke`);
    const known = await setup();
    const { inviteUrl } = await invite(known.owner.email);
    await ok(known.admin, 'POST', '/api/me/invitations/accept', { token: tokenOf(inviteUrl) });
    await ok(known.admin, 'POST', '/api/me/active-workspace', { workspaceId: known.id });

    const keys = `${WS}/api-keys`;
    const created = await ok<CreatedApiKeyDto>(admin, 'POST', keys, { name: 'k', ownerUserId: member.userId });
    const verifier = t.app.get(ApiKeyVerifier);
    // The last-used update runs next to the request, never inside a transaction.
    expect(await verifier.verify(created.secret)).not.toBeNull();
    await verifier.flush();
    await ok(admin, 'PATCH', `${keys}/${created.apiKey.id}`, { spendingLimit: '5', ownerUserId: member.userId });
    const rotated = await ok<CreatedApiKeyDto>(admin, 'POST', `${keys}/${created.apiKey.id}/rotate`);
    expect(await verifier.verify(rotated.secret)).not.toBeNull();
    await ok(admin, 'POST', `${keys}/${created.apiKey.id}/revoke`);
    await ok(admin, 'DELETE', `${WS}/members/${member.userId}`);
  });

  it('operator and reseller', async () => {
    const reseller = await newWorkspace();
    const base = `/api/admin/workspaces/${reseller.workspace.id}`;
    await ok(op, 'POST', `${base}/admin-invitation`, { email: uniqueEmail() });
    await ok(op, 'POST', `${base}/suspend`);
    await ok(op, 'POST', `${base}/reactivate`);
    await ok(op, 'POST', `${base}/reseller`, { enabled: true });
    const customer = await newWorkspace({ resellerWorkspaceId: reseller.workspace.id });
    await ok(op, 'POST', `/api/admin/workspaces/${customer.workspace.id}/unlink-reseller`);
    await ok(op, 'POST', `/api/admin/workspaces/${customer.workspace.id}/link-reseller`, {
      resellerWorkspaceId: reseller.workspace.id,
    });

    const actor = await addMember(t, reseller.workspace.id, 'ADMIN');
    const seller = await login(t, actor);
    const own = await ok<{ customer: { id: string } }>(seller, 'POST', '/api/reseller/customers', {
      name: 'Customer',
      adminEmail: uniqueEmail(),
    });
    await ok(seller, 'POST', `/api/reseller/customers/${own.customer.id}/admin-invitation`, { email: uniqueEmail() });

    await ok(op, 'POST', `/api/admin/users/${actor.userId}/operator`, { enabled: true });
    await ok(op, 'POST', `/api/admin/users/${actor.userId}/operator`, { enabled: false });
    const email = uniqueEmail();
    await post('/api/public/access-requests', { company: 'c', name: 'n', email });
    const { id } = await t.db.accessRequest.findFirstOrThrow({ where: { email } });
    await ok(op, 'POST', `/api/admin/access-requests/${id}/handle`);

    const notification = await t.db.notification.create({
      data: { userId: op.me.user.id, workspaceId: null, kind: 'test', params: {} },
    });
    await ok(op, 'POST', `/api/notifications/${notification.id}/read`);
    await ok(op, 'POST', '/api/notifications/read-all');
  });

  it('deletion of workspaces and accounts, purge job', async () => {
    const { owner, id, admin, name } = await setup();
    const leaving = await addMember(t, id);
    await ok(admin, 'POST', `${WS}/api-keys`, { name: 'k' });
    await ok(admin, 'POST', `${WS}/invitations`, { email: uniqueEmail() });
    await ok(await login(t, leaving), 'POST', '/api/me/delete', { password: leaving.password });
    await ok(admin, 'POST', `${WS}/deletion`, { confirmName: name });
    await ok(admin, 'DELETE', `${WS}/deletion`);
    await ok(admin, 'POST', `${WS}/deletion`, { confirmName: name });
    await ok(op, 'POST', `/api/admin/workspaces/${id}/delete`, { confirmName: name });
    await ok(op, 'POST', `/api/admin/users/${owner.userId}/delete`, { confirmEmail: owner.email });
    await t.app.get(IdentityPurgeJob).run();
    await t.app.get<InProcessEventBus>(EVENT_BUS).drain();
  });

  it('has covered every write the identity domain offers', () => {
    expect(unservedWrites(t, CONTROLLERS)).toEqual([]);
  });

  it('answers many callers at once', async () => {
    const { admin } = await setup();
    const actors: Actor[] = await Promise.all([1, 2, 3].map(() => createUser(t)));
    const created = await Promise.all([
      ...Array.from({ length: 20 }, (_, n) => admin.request('POST', `${WS}/api-keys`, { name: `k${n}` })),
      ...Array.from({ length: 10 }, () => admin.request('POST', `${WS}/invitations`, { email: uniqueEmail() })),
      ...actors.map((actor) =>
        publicPost(t, '/api/auth/login', { email: actor.email, password: actor.password }),
      ),
    ]);
    expect(new Set(created.map((res) => res.statusCode))).toEqual(new Set([200, 201]));
  });
});

// Queued inside the transaction that creates the link, over the connections of the job queue.
describe('links by mail on a single database connection', () => {
  it('queues invitations and reset links, also many at once', async () => {
    const t = await startTestApp({
      singleConnection: true,
      env: {
        MUXAI_MODE: 'live',
        // The rule about operators without a second factor has its own tests.
        OPERATOR_SECOND_FACTOR: 'optional',
        MAIL_DRIVER: 'smtp',
        SMTP_URL: 'smtp://127.0.0.1:4109', // nothing listens: only a worker would connect
        MAIL_FROM: 'MuxAI <no-reply@muxai.test>',
      },
    });
    try {
      const actor = await createUser(t, { isPlatformOperator: true });
      await createWorkspaceWith(t, actor);
      const admin = await login(t, actor);
      const invited = await Promise.all(
        Array.from({ length: 10 }, () => admin.request('POST', `${WS}/invitations`, { email: uniqueEmail() })),
      );
      for (const res of invited)
        expect(dataOf<CreatedInvitation>(res, 'invite').invitation.mail?.status).toBe('QUEUED');
      await ok(admin, 'POST', `/api/admin/users/${(await createUser(t)).userId}/password-reset`);
    } finally {
      await t.app.close();
    }
  });
});
