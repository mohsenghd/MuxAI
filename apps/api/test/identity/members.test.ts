// Invitations and member administration.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EVENT_BUS, SESSION_COOKIE, type CreatedInvitation, type DomainEvent } from '@muxai/contracts';
import { ApiKeyVerifier } from '../../src/domains/identity/api-keys/api-key-verifier.ts';
import type { InProcessEventBus } from '../../src/common/events/in-process-event-bus.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  publicPost,
  startTestApp,
  tokenOf,
  uniqueEmail,
  type Actor,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

const WS = '/api/workspaces/current';
const DAY = 24 * 3_600_000;
const PASSWORD = 'a-good-password';

describe('invitations and members', () => {
  let t: TestApp;
  let owner: Actor;
  let admin: SessionClient;
  let ws: string;
  const events: DomainEvent[] = [];

  beforeAll(async () => {
    t = await startTestApp();
    const bus = t.app.get<InProcessEventBus>(EVENT_BUS);
    for (const type of ['member.suspended', 'member.removed', 'apikey.revoked'] as const) {
      bus.subscribe(type, (e) => void events.push(e));
    }
  });
  afterAll(async () => {
    await t.app.close();
  });
  beforeEach(async () => {
    owner = await createUser(t);
    ws = await createWorkspaceWith(t, owner);
    admin = await login(t, owner);
    events.length = 0;
  });
  afterEach(() => t.clock.reset());

  const invite = async (email = uniqueEmail(), role = 'MEMBER') => {
    const res = await admin.request('POST', `${WS}/invitations`, { email, role });
    if (res.statusCode !== 201) throw new Error(`invite failed: ${res.body}`);
    return res.json<{ data: CreatedInvitation }>().data;
  };
  const accept = (token: string, extra: object = {}) =>
    publicPost(t, '/api/public/invitations/accept', { token, name: 'New Person', password: PASSWORD, ...extra });
  const drain = () => t.app.get<InProcessEventBus>(EVENT_BUS).drain();

  describe('invitations', () => {
    it('lets a new person join once, with the invited role, and signs them in', async () => {
      const email = uniqueEmail();
      const created = await invite(` ${email.toUpperCase()} `, 'MEMBER');
      const token = tokenOf(created.inviteUrl);
      expect(created.inviteUrl).toBe(`${t.env.WEB_ORIGIN}/fa/invite#token=${token}`);

      const preview = await publicPost(t, '/api/public/invitations/preview', { token });
      expect(preview.json().data).toMatchObject({ email, role: 'MEMBER', accountExists: false });

      const res = await accept(token, { role: 'ADMIN', email: uniqueEmail('other') });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({
        user: { email, isPlatformOperator: false },
        activeWorkspaceId: ws,
        memberships: [{ workspaceId: ws, role: 'MEMBER' }],
      });
      expect(res.cookies.find((c) => c.name === SESSION_COOKIE)?.httpOnly).toBe(true);

      const again = await accept(token);
      expect(again.statusCode).toBe(400);
      expect(again.json().error.code).toBe('INVALID_INVITATION');
      const list = (await admin.request('GET', `${WS}/invitations`)).json().data;
      expect(list).toMatchObject([{ id: created.invitation.id, status: 'ACCEPTED' }]);
    });

    it('stores only a hash, and never logs or lists the token', async () => {
      const created = await invite();
      const token = tokenOf(created.inviteUrl);
      const row = await t.db.invitation.findUniqueOrThrow({ where: { id: created.invitation.id } });
      expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      await publicPost(t, '/api/public/invitations/preview', { token });
      expect((await admin.request('GET', `${WS}/invitations`)).body).not.toContain(token);
      expect(t.logs()).not.toContain(token);
      const trail = await t.db.auditLogEntry.findMany({ where: { workspaceId: ws } });
      expect(JSON.stringify(trail)).not.toContain(token);
    });

    it('creates exactly one membership when accepted twice at once', async () => {
      const { inviteUrl, invitation } = await invite();
      const results = await Promise.all([1, 2, 3].map(() => accept(tokenOf(inviteUrl))));
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(results.every((r) => [200, 400, 409].includes(r.statusCode))).toBe(true);
      expect(await t.db.membership.count({ where: { workspaceId: ws, user: { email: invitation.email } } })).toBe(1);
    });

    it('expires after seven days, after which the email can be invited again', async () => {
      const first = await invite();
      t.clock.advance(7 * DAY + 1000);
      expect((await accept(tokenOf(first.inviteUrl))).json().error.code).toBe('INVALID_INVITATION');
      admin = await login(t, owner);
      const second = await invite(first.invitation.email);
      expect((await accept(tokenOf(second.inviteUrl))).statusCode).toBe(200);
    });

    it('keeps one open invitation per email; resending replaces the link and revoking kills it', async () => {
      const first = await invite();
      const { id, email } = first.invitation;
      const duplicate = await admin.request('POST', `${WS}/invitations`, { email, role: 'ADMIN' });
      expect(duplicate.json().error.code).toBe('INVITATION_OPEN');

      const resent = (await admin.request('POST', `${WS}/invitations/${id}/resend`)).json<{ data: CreatedInvitation }>();
      expect(resent.data.invitation.id).toBe(id);
      expect((await accept(tokenOf(first.inviteUrl))).statusCode).toBe(400);

      const revoked = await admin.request('POST', `${WS}/invitations/${id}/revoke`);
      expect(revoked.json().data.status).toBe('REVOKED');
      expect((await accept(tokenOf(resent.data.inviteUrl))).statusCode).toBe(400);
      expect((await admin.request('POST', `${WS}/invitations/${id}/resend`)).json().error.code).toBe('INVITATION_CLOSED');
      expect((await admin.request('POST', `${WS}/invitations/${id}/revoke`)).statusCode).toBe(200);
      const revocations = { action: 'invitation.revoked', targetId: id };
      expect(await t.db.auditLogEntry.count({ where: revocations })).toBe(1);
    });

    it('lets only the invited, signed-in account join; the password form cannot take it over', async () => {
      const existing = await createUser(t);
      const { inviteUrl } = await invite(existing.email);
      const token = tokenOf(inviteUrl);
      const preview = await publicPost(t, '/api/public/invitations/preview', { token });
      expect(preview.json().data.accountExists).toBe(true);
      expect((await accept(token)).json().error.code).toBe('ACCOUNT_EXISTS');

      const stranger = await login(t, await createUser(t));
      const refused = await stranger.request('POST', '/api/me/invitations/accept', { token });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('INVITATION_EMAIL_MISMATCH');

      const session = await login(t, existing);
      expect(session.me.activeWorkspaceId).toBeNull();
      const joined = await session.request('POST', '/api/me/invitations/accept', { token });
      expect(joined.json().data).toMatchObject({ activeWorkspaceId: ws });
      expect((await session.request('GET', WS)).json().data.id).toBe(ws);
      // The original password still works.
      await login(t, existing);
    });

    it('refuses to invite a member, and refuses acceptance into a suspended workspace', async () => {
      const member = await addMember(t, ws);
      const res = await admin.request('POST', `${WS}/invitations`, { email: member.email });
      expect(res.json().error.code).toBe('ALREADY_MEMBER');

      const { inviteUrl } = await invite();
      await t.db.workspace.update({ where: { id: ws }, data: { status: 'SUSPENDED' } });
      expect((await accept(tokenOf(inviteUrl))).json().error.code).toBe('INVALID_INVITATION');
    });

    it('checks the web origin on public posts', async () => {
      const { inviteUrl } = await invite();
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/public/invitations/accept',
        headers: { origin: 'https://evil.example' },
        payload: { token: tokenOf(inviteUrl), name: 'x', password: PASSWORD },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe('members', () => {
    const member = (id: string) => `${WS}/members/${id}`;

    it('lists members and changes role and models, effective on the next request', async () => {
      const actor = await addMember(t, ws);
      const session = await login(t, actor);
      expect((await session.request('GET', `${WS}/members`)).statusCode).toBe(403);
      const res = await admin.request('PATCH', member(actor.userId), { role: 'ADMIN', allowedModels: ['m1'] });
      expect(res.json().data).toMatchObject({ role: 'ADMIN', allowedModels: ['m1'] });
      const list = await session.request('GET', `${WS}/members`);
      expect(list.json().data).toHaveLength(2);
      expect(list.body).not.toContain('passwordHash');
    });

    it('sets workspace-wide models and the name', async () => {
      const res = await admin.request('PATCH', WS, { name: 'Renamed', allowedModels: [] });
      expect(res.json().data).toMatchObject({ name: 'Renamed', allowedModels: [] });
      expect((await admin.request('PATCH', WS, { allowedModels: null })).json().data).toMatchObject({
        name: 'Renamed',
        allowedModels: null,
      });
    });

    it('suspension ends workspace access and stops owned keys at once; reactivation restores them', async () => {
      const actor = await addMember(t, ws);
      const [session, second] = [await login(t, actor), await login(t, actor)];
      const key = await admin.request('POST', `${WS}/api-keys`, { name: 'k', ownerUserId: actor.userId });
      const { secret } = key.json().data;
      const verifier = t.app.get(ApiKeyVerifier);
      expect(await verifier.verify(secret)).not.toBeNull();

      const res = await admin.request('POST', `${member(actor.userId)}/suspend`);
      expect(res.json().data.status).toBe('SUSPENDED');
      expect(await verifier.verify(secret)).toBeNull();
      for (const s of [session, second]) {
        const denied = await s.request('GET', WS);
        expect(denied.json().error.code).toBe('NO_ACTIVE_WORKSPACE');
        expect((await s.request('POST', '/api/me/active-workspace', { workspaceId: ws })).statusCode).toBe(404);
      }
      await admin.request('POST', `${member(actor.userId)}/suspend`);
      await drain();
      expect(events).toEqual([{ type: 'member.suspended', workspaceId: ws, userId: actor.userId }]);

      await admin.request('POST', `${member(actor.userId)}/reactivate`);
      expect(await verifier.verify(secret)).not.toBeNull();
      expect((await session.request('POST', '/api/me/active-workspace', { workspaceId: ws })).statusCode).toBe(200);
    });

    it('leaves the sessions of the person in other workspaces alone', async () => {
      const actor = await addMember(t, ws);
      const other = await createWorkspaceWith(t, actor);
      const session = await login(t, actor);
      await session.request('POST', '/api/me/active-workspace', { workspaceId: other });
      await admin.request('POST', `${member(actor.userId)}/suspend`);
      expect((await session.request('GET', WS)).json().data.id).toBe(other);
    });

    it('removal ends access and revokes owned keys for good, even after rejoining', async () => {
      const actor = await addMember(t, ws);
      const session = await login(t, actor);
      const owned = (await admin.request('POST', `${WS}/api-keys`, { name: 'k', ownerUserId: actor.userId })).json().data;
      const service = (await admin.request('POST', `${WS}/api-keys`, { name: 'service' })).json().data;
      const verifier = t.app.get(ApiKeyVerifier);

      expect((await admin.request('DELETE', member(actor.userId))).json()).toEqual({ data: { ok: true } });
      expect((await session.request('GET', WS)).statusCode).toBe(403);
      await drain();
      expect(events).toEqual([
        { type: 'member.removed', workspaceId: ws, userId: actor.userId },
        { type: 'apikey.revoked', workspaceId: ws, apiKeyId: owned.apiKey.id },
      ]);
      await t.identity.ensureMembership({ workspaceId: ws, userId: actor.userId, role: 'MEMBER' });
      expect(await verifier.verify(owned.secret)).toBeNull();
      expect(await verifier.verify(service.secret)).not.toBeNull();
      expect((await admin.request('DELETE', member('missing'))).statusCode).toBe(404);
    });

    it('never loses the last admin, by any route', async () => {
      await addMember(t, ws);
      for (const attempt of [
        admin.request('PATCH', member(owner.userId), { role: 'MEMBER' }),
        admin.request('POST', `${member(owner.userId)}/suspend`),
        admin.request('DELETE', member(owner.userId)),
      ]) {
        const res = await attempt;
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe('LAST_ADMIN');
      }
      expect((await admin.request('GET', `${WS}/members`)).statusCode).toBe(200);
    });

    it('serializes two admins who demote each other at the same time', async () => {
      const other = await addMember(t, ws, 'ADMIN');
      const otherSession = await login(t, other);
      const results = await Promise.all([
        admin.request('PATCH', member(other.userId), { role: 'MEMBER' }),
        otherSession.request('PATCH', member(owner.userId), { role: 'MEMBER' }),
      ]);
      // The loser sees LAST_ADMIN, or 403 when its own demotion was already visible to the guard.
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(await t.db.membership.count({ where: { workspaceId: ws, role: 'ADMIN', status: 'ACTIVE' } })).toBe(1);
    });
  });
});
