// Data deletion: workspaces (admin request, operator confirmation) and accounts (anonymization).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIT_PORT,
  BILLING_PORT,
  DIRECTORY_PORT,
  EVENT_BUS,
  STORAGE_PORT,
  type AuditPort,
  type BillingPort,
  type DirectoryPort,
  type DomainEvent,
  type StorageArea,
  type StoragePort,
} from '@muxai/contracts';
import type { InProcessEventBus } from '../../src/common/events/in-process-event-bus.ts';
import { ApiKeyVerifier } from '../../src/domains/identity/api-keys/api-key-verifier.ts';
import { deletedUserEmail } from '../../src/domains/identity/deletion/deletion.service.ts';
import { IdentityPurgeJob } from '../../src/domains/identity/jobs/purge.job.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  postLogin,
  publicPost,
  startTestApp,
  tokenOf,
  uniqueEmail,
  type Actor,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

const WS = '/api/workspaces/current';
const DELETION = `${WS}/deletion`;

describe('data deletion', () => {
  let t: TestApp;
  let op: SessionClient;
  let bus: InProcessEventBus;
  const events: DomainEvent[] = [];

  beforeAll(async () => {
    t = await startTestApp({ env: { MUXAI_MODE: 'demo' } });
    op = await login(t, await createUser(t, { isPlatformOperator: true }));
    bus = t.app.get<InProcessEventBus>(EVENT_BUS);
    for (const type of ['workspace.deleted', 'workspace.suspended', 'user.deleted', 'member.removed', 'apikey.revoked'] as const) {
      bus.subscribe(type, (e) => void events.push(e));
    }
  });
  afterAll(async () => {
    await t.app.close();
  });
  beforeEach(async () => {
    await bus.drain();
    events.length = 0;
  });

  const code = (res: { json: () => { error: { code: string } } }) => res.json().error.code;
  const setup = async () => {
    const owner = await createUser(t);
    const ws = await createWorkspaceWith(t, owner);
    const admin = await login(t, owner);
    const { name } = (await admin.request('GET', WS)).json().data as { name: string };
    return { owner, ws, admin, name };
  };
  const confirm = (ws: string, confirmName: string) =>
    op.request('POST', `/api/admin/workspaces/${ws}/delete`, { confirmName });

  describe('workspace', () => {
    it('needs an open request and both typed names; the workspace works until then', async () => {
      const { ws, admin, name } = await setup();
      expect(code(await confirm(ws, name))).toBe('DELETION_NOT_REQUESTED');
      expect(code(await admin.request('POST', DELETION, { confirmName: 'other' }))).toBe('CONFIRMATION_MISMATCH');
      expect((await admin.request('GET', DELETION)).json()).toEqual({ data: null });

      const requests = await Promise.all([1, 2].map(() => admin.request('POST', DELETION, { confirmName: name })));
      expect(requests.map((r) => r.statusCode)).toEqual([201, 201]);
      expect(requests[0]?.json()).toEqual(requests[1]?.json());
      const open = (await op.request('GET', '/api/admin/deletion-requests?status=REQUESTED&limit=100')).json().data;
      expect(open).toContainEqual(expect.objectContaining({ workspaceId: ws, workspaceName: name, status: 'REQUESTED' }));

      expect(code(await confirm(ws, 'other'))).toBe('CONFIRMATION_MISMATCH');
      expect((await admin.request('GET', WS)).statusCode).toBe(200);

      // Withdrawn: the operator can no longer confirm, and it can be requested again.
      expect((await admin.request('DELETE', DELETION)).statusCode).toBe(200);
      expect(code(await admin.request('DELETE', DELETION))).toBe('DELETION_NOT_REQUESTED');
      expect(code(await confirm(ws, name))).toBe('DELETION_NOT_REQUESTED');
      expect((await admin.request('POST', DELETION, { confirmName: name })).json().data.status).toBe('REQUESTED');
    });

    it('ends all access, removes personal data and files, keeps payment proofs and the trail', async () => {
      const { owner, ws, admin, name } = await setup();
      await addMember(t, ws);
      const email = uniqueEmail();
      const { inviteUrl } = (await admin.request('POST', `${WS}/invitations`, { email })).json().data;
      const { secret, apiKey } = (await admin.request('POST', `${WS}/api-keys`, { name: 'k' })).json().data;
      const storage = t.app.get<StoragePort>(STORAGE_PORT);
      const put = (area: StorageArea) =>
        storage.put({ workspaceId: ws, area, name: 'f' }, Buffer.from(area), { contentType: 'text/plain' });
      const [document, media, proof] = [await put('documents'), await put('media'), await put('payments')];
      const other = await setup();
      const foreign = await storage.put({ workspaceId: other.ws, area: 'documents', name: 'f' }, Buffer.from('x'), {
        contentType: 'text/plain',
      });
      const trail = async () =>
        (await t.db.auditLogEntry.findMany({ where: { workspaceId: ws } })).map((e) => e.action).sort();
      const before = await trail();

      await admin.request('POST', DELETION, { confirmName: name });
      const res = await confirm(ws, name);
      expect(res.json().data).toMatchObject({ status: 'COMPLETED', workspaceId: ws });

      expect((await admin.request('GET', WS)).statusCode).toBe(403);
      expect((await admin.request('GET', '/api/me')).json().data.memberships).toEqual([]);
      expect(await t.app.get(ApiKeyVerifier).verify(secret)).toBeNull();
      const accept = await publicPost(t, '/api/public/invitations/accept', {
        token: tokenOf(inviteUrl),
        name: 'x',
        password: 'a-good-password',
      });
      expect(code(accept)).toBe('INVALID_INVITATION');
      const where = { workspaceId: ws };
      expect(await t.db.membership.count({ where })).toBe(0);
      expect(await t.db.invitation.count({ where })).toBe(0);
      expect(await t.db.devMail.count({ where })).toBe(0);
      for (const ref of [document, media]) {
        await expect(storage.getForWorkspace(ref, ws)).rejects.toMatchObject({ status: 404 });
      }
      (await storage.getForWorkspace(proof, ws)).resume();
      (await storage.getForWorkspace(foreign, other.ws)).resume();
      // What billing refers to is still there.
      expect(await t.app.get<DirectoryPort>(DIRECTORY_PORT).getWorkspace(ws)).toMatchObject({ name, status: 'SUSPENDED' });
      expect(await t.db.apiKey.count({ where: { id: apiKey.id, status: 'REVOKED' } })).toBe(1);
      expect(await t.db.user.count({ where: { id: owner.userId, status: 'ACTIVE' } })).toBe(1);

      await bus.drain();
      // Nothing of the trail is lost; billing adds its own entry when it closes the wallet.
      const added = ['workspace.deletion_requested', 'workspace.deleted', 'wallet.closed'];
      expect(await trail()).toEqual([...before, ...added].sort());
      expect(events).toEqual([
        { type: 'workspace.suspended', workspaceId: ws },
        { type: 'apikey.revoked', workspaceId: ws, apiKeyId: apiKey.id },
        { type: 'workspace.deleted', workspaceId: ws },
      ]);

      // Final: no way back and no second deletion.
      expect(code(await op.request('POST', `/api/admin/workspaces/${ws}/reactivate`))).toBe('WORKSPACE_DELETED');
      const invite = await op.request('POST', `/api/admin/workspaces/${ws}/admin-invitation`, { email });
      expect(code(invite)).toBe('WORKSPACE_DELETED');
      expect(code(await confirm(ws, name))).toBe('WORKSPACE_DELETED');
    });

    it('refuses a reseller with customers until they are deleted themselves', async () => {
      const reseller = await setup();
      const customer = await setup();
      await t.identity.setReseller(reseller.ws, true);
      await t.identity.linkCustomer(reseller.ws, customer.ws);
      await reseller.admin.request('POST', DELETION, { confirmName: reseller.name });
      expect(code(await confirm(reseller.ws, reseller.name))).toBe('RESELLER_HAS_CUSTOMERS');
      // The refused attempt left the request open.
      expect((await reseller.admin.request('GET', DELETION)).json().data.status).toBe('REQUESTED');

      await customer.admin.request('POST', DELETION, { confirmName: customer.name });
      expect((await confirm(customer.ws, customer.name)).statusCode).toBe(200);
      const reinvite = `/api/reseller/customers/${customer.ws}/admin-invitation`;
      expect(code(await reseller.admin.request('POST', reinvite, { email: uniqueEmail() }))).toBe('WORKSPACE_DELETED');
      expect((await confirm(reseller.ws, reseller.name)).statusCode).toBe(200);
    });
  });

  describe('workspace with credit', () => {
    const url = (ws: string) => `/api/admin/workspaces/${ws}/delete`;
    const listed = async (ws: string) => {
      const res = await op.request('GET', '/api/admin/deletion-requests?limit=100');
      return (res.json().data as { workspaceId: string }[]).find((r) => r.workspaceId === ws);
    };

    it('shows the balance and needs an acknowledgement; billing then closes the wallet', async () => {
      const { ws, admin, name } = await setup();
      const granted = await op.request('POST', '/api/admin/billing/grants', {
        workspaceId: ws,
        amount: '12.500000000',
        kind: 'PROMO',
        expiresAt: null,
        idempotencyKey: randomUUID(),
      });
      expect(granted.statusCode, granted.body).toBe(201);
      const credit = { available: '12.500000000', reserved: '0.000000000' };
      expect((await admin.request('POST', DELETION, { confirmName: name })).json().data.credit).toEqual(credit);
      expect(await listed(ws)).toMatchObject({ status: 'REQUESTED', credit });

      for (const body of [{ confirmName: name }, { confirmName: name, acknowledgeCredit: false }]) {
        const refused = await op.request('POST', url(ws), body);
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toMatchObject({ code: 'CREDIT_REMAINING', details: credit });
      }
      // Refused means nothing happened, and a truthy value that is not `true` is no decision.
      expect((await op.request('POST', url(ws), { confirmName: name, acknowledgeCredit: 'yes' })).statusCode).toBe(400);
      expect((await admin.request('GET', DELETION)).json().data).toMatchObject({ status: 'REQUESTED', credit });
      expect(events).toEqual([]);
      const billing = t.app.get<BillingPort>(BILLING_PORT);
      // An acknowledgement does not replace the typed name.
      const mismatch = await op.request('POST', url(ws), { confirmName: 'other', acknowledgeCredit: true });
      expect(code(mismatch)).toBe('CONFIRMATION_MISMATCH');

      const done = await op.request('POST', url(ws), { confirmName: name, acknowledgeCredit: true });
      expect(done.json().data).toMatchObject({ status: 'COMPLETED', credit: null });
      const entry = await t.db.auditLogEntry.findFirstOrThrow({ where: { workspaceId: ws, action: 'workspace.deleted' } });
      expect(entry.metadata).toMatchObject({ credit, creditAcknowledged: true });

      await bus.drain();
      expect(events).toContainEqual({ type: 'workspace.deleted', workspaceId: ws });
      expect(await t.db.auditLogEntry.count({ where: { workspaceId: ws, action: 'wallet.closed' } })).toBe(1);
      // The money is not erased with the workspace.
      expect((await billing.getWorkspaceCredit([ws])).get(ws)).toEqual({ available: 12_500_000_000n, reserved: 0n });
      expect(await listed(ws)).toMatchObject({ status: 'COMPLETED', credit: null });
    });

    it('counts credit that is only reserved, and reads it at confirmation time', async () => {
      const { ws, admin, name } = await setup();
      const requested = (await admin.request('POST', DELETION, { confirmName: name })).json().data;
      expect(requested.credit).toEqual({ available: '0.000000000', reserved: '0.000000000' });
      const spy = vi
        .spyOn(t.app.get<BillingPort>(BILLING_PORT), 'closeWallet')
        .mockResolvedValue({ available: 0n, reserved: 1n });
      try {
        const refused = await confirm(ws, name);
        expect(refused.json().error).toMatchObject({
          code: 'CREDIT_REMAINING',
          details: { available: '0.000000000', reserved: '0.000000001' },
        });
      } finally {
        spy.mockRestore();
      }
      // Without credit no acknowledgement is needed.
      expect((await confirm(ws, name)).statusCode).toBe(200);
    });

    const grant = (ws: string, amount: string) =>
      op.request('POST', '/api/admin/billing/grants', {
        workspaceId: ws,
        amount,
        kind: 'PROMO',
        expiresAt: null,
        idempotencyKey: randomUUID(),
      });

    it('leaves the wallet open when the deletion is refused', async () => {
      const { ws, admin, name } = await setup();
      await grant(ws, '1.000000000');
      await admin.request('POST', DELETION, { confirmName: name });
      expect(code(await confirm(ws, name))).toBe('CREDIT_REMAINING');
      expect((await grant(ws, '1.000000000')).statusCode).toBe(201);
      expect(await t.db.auditLogEntry.count({ where: { workspaceId: ws, action: 'wallet.closed' } })).toBe(0);
    });

    it('refuses when the credit is not what the operator was shown', async () => {
      const { ws, admin, name } = await setup();
      await grant(ws, '5.000000000');
      const expectedCredit = (await admin.request('POST', DELETION, { confirmName: name })).json().data.credit;
      await grant(ws, '500.000000000');
      const body = { confirmName: name, acknowledgeCredit: true, expectedCredit };
      const refused = await op.request('POST', url(ws), body);
      expect(refused.statusCode).toBe(409);
      const current = { available: '505.000000000', reserved: '0.000000000' };
      expect(refused.json().error).toMatchObject({ code: 'CREDIT_CHANGED', details: current });
      expect((await op.request('POST', url(ws), { ...body, expectedCredit: current })).statusCode).toBe(200);
    });

    it('lets no credit slip in between the check and the deletion', async () => {
      const { ws, admin, name } = await setup();
      await admin.request('POST', DELETION, { confirmName: name });
      const billing = t.app.get<BillingPort>(BILLING_PORT);
      const close = billing.closeWallet.bind(billing);
      let funding: ReturnType<typeof grant> | undefined;
      let finishedInside = false;
      // The worst moment: the check has passed and the deletion is not committed yet.
      const spy = vi.spyOn(billing, 'closeWallet').mockImplementation(async (id, options) => {
        const left = await close(id, options);
        funding = grant(ws, '500.000000000').then((res) => {
          finishedInside = true;
          return res;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(finishedInside).toBe(false); // waits for the wallet lock
        return left;
      });
      try {
        expect((await confirm(ws, name)).statusCode).toBe(200);
      } finally {
        spy.mockRestore();
      }
      const late = await funding;
      expect(late?.json().error).toMatchObject({ code: 'WORKSPACE_SUSPENDED', details: { deleted: true } });
      expect((await billing.getWorkspaceCredit([ws])).get(ws)).toEqual({ available: 0n, reserved: 0n });
    });

    it('never deletes unacknowledged credit, whoever wins a real race', async () => {
      for (let i = 0; i < 8; i += 1) {
        const { ws, admin, name } = await setup();
        await admin.request('POST', DELETION, { confirmName: name });
        const [funded, deleted] = await Promise.all([grant(ws, '1.000000000'), confirm(ws, name)]);
        expect([funded.statusCode === 201, deleted.statusCode === 200]).toContain(false);
        expect([funded.statusCode === 201, deleted.statusCode === 200]).toContain(true);
      }
    });
  });

  describe('account', () => {
    const remove = (session: SessionClient, actor: Actor) =>
      session.request('POST', '/api/me/delete', { password: actor.password });

    it('anonymizes the person, ends access everywhere and keeps the audit trail', async () => {
      const { ws, admin } = await setup();
      const actor = await addMember(t, ws);
      const session = await login(t, actor);
      const second = await login(t, actor);
      await session.request('PATCH', '/api/me', { name: 'Very Personal Name' });
      const key = (await admin.request('POST', `${WS}/api-keys`, { name: 'k', ownerUserId: actor.userId })).json().data;
      await publicPost(t, '/api/public/access-requests', { company: 'c', name: 'n', email: actor.email });
      await t.app.get<AuditPort>(AUDIT_PORT).record({
        principal: null,
        workspaceId: ws,
        action: 'x',
        targetType: 'user',
        targetId: actor.userId,
      });
      const trail = await t.db.auditLogEntry.count({ where: { OR: [{ actorId: actor.userId }, { targetId: actor.userId }] } });

      const wrong = await session.request('POST', '/api/me/delete', { password: 'wrong' });
      expect(code(wrong)).toBe('WRONG_PASSWORD');
      const res = await remove(session, actor);
      expect(res.statusCode).toBe(200);
      expect(res.headers['set-cookie']).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/);

      const row = await t.db.user.findUniqueOrThrow({ where: { id: actor.userId } });
      expect(row).toMatchObject({ email: deletedUserEmail(actor.userId), name: 'Deleted user', status: 'SUSPENDED' });
      for (const s of [session, second]) expect((await s.request('GET', '/api/me')).statusCode).toBe(401);
      expect((await postLogin(t, actor.email, actor.password)).statusCode).toBe(401);
      expect((await postLogin(t, row.email, actor.password)).statusCode).toBe(401);
      expect(await t.app.get(ApiKeyVerifier).verify(key.secret)).toBeNull();
      const userId = actor.userId;
      expect(await t.db.session.count({ where: { userId } })).toBe(0);
      expect(await t.db.membership.count({ where: { userId } })).toBe(0);
      expect(await t.db.accessRequest.count({ where: { email: actor.email } })).toBe(0);
      const after = await t.db.auditLogEntry.count({ where: { OR: [{ actorId: userId }, { targetId: userId }] } });
      expect(after).toBeGreaterThan(trail);
      // Usage and invoices of the workspace can still resolve the ID.
      const [summary] = await t.app.get<DirectoryPort>(DIRECTORY_PORT).getUsers([userId]);
      expect(summary?.name).toBe('Deleted user');

      await bus.drain();
      expect(events).toEqual([
        { type: 'member.removed', workspaceId: ws, userId },
        { type: 'apikey.revoked', workspaceId: ws, apiKeyId: key.apiKey.id },
        { type: 'user.deleted', userId },
      ]);
      // The address is free again, for a new and separate account.
      const again = await t.identity.ensureUser({ email: actor.email, password: `pw-${randomUUID()}`, name: 'New' });
      expect(again.id).not.toBe(userId);
    });

    it('refuses the last admin, naming the workspace, and changes nothing', async () => {
      const { owner, ws, admin, name } = await setup();
      await addMember(t, ws);
      const res = await remove(admin, owner);
      expect(code(res)).toBe('LAST_ADMIN');
      expect(res.json().error.details).toEqual({ workspaces: [name] });
      expect((await admin.request('GET', WS)).statusCode).toBe(200);
      expect(events).toEqual([]);
      await addMember(t, ws, 'ADMIN');
      expect((await remove(admin, owner)).statusCode).toBe(200);
    });

    it('serializes two admins who delete their accounts at the same time', async () => {
      const { owner, ws, admin } = await setup();
      const other = await addMember(t, ws, 'ADMIN');
      const otherSession = await login(t, other);
      const results = await Promise.all([remove(admin, owner), remove(otherSession, other)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await t.db.membership.count({ where: { workspaceId: ws, role: 'ADMIN' } })).toBe(1);
    });

    it('never leaves a membership behind when an invitation is accepted at the same time', async () => {
      for (let i = 0; i < 5; i += 1) {
        const { ws, admin } = await setup();
        const actor = await createUser(t);
        const session = await login(t, actor);
        const { inviteUrl } = (await admin.request('POST', `${WS}/invitations`, { email: actor.email })).json().data;
        const [deleted, joined] = await Promise.all([
          remove(session, actor),
          session.request('POST', '/api/me/invitations/accept', { token: tokenOf(inviteUrl) }),
        ]);
        expect([200, 409]).toContain(deleted.statusCode);
        expect(joined.statusCode).toBeLessThan(500);
        const memberships = await t.db.membership.count({ where: { userId: actor.userId, workspaceId: ws } });
        if (deleted.statusCode === 200) expect(memberships).toBe(0);
      }
    });

    it('lets an operator delete a user by exact email, but not the last operator', async () => {
      const actor = await createUser(t);
      const url = `/api/admin/users/${actor.userId}/delete`;
      expect(code(await op.request('POST', url, { confirmEmail: uniqueEmail() }))).toBe('CONFIRMATION_MISMATCH');
      expect((await op.request('POST', url, { confirmEmail: actor.email })).statusCode).toBe(200);
      const again = await op.request('POST', url, { confirmEmail: deletedUserEmail(actor.userId).toLowerCase() });
      expect(again.statusCode).toBe(404);
      const grant = await op.request('POST', `/api/admin/users/${actor.userId}/operator`, { enabled: true });
      expect(code(grant)).toBe('USER_NOT_ACTIVE');

      const me = op.me.user;
      await t.db.user.updateMany({ where: { id: { not: me.id }, isPlatformOperator: true }, data: { isPlatformOperator: false } });
      const self = await op.request('POST', `/api/admin/users/${me.id}/delete`, { confirmEmail: me.email });
      expect(code(self)).toBe('LAST_OPERATOR');
    });
  });

  it('repeats the purge, so a lost event or a failed file removal is repaired', async () => {
    const { ws, admin, name } = await setup();
    await admin.request('POST', DELETION, { confirmName: name });
    await confirm(ws, name);
    const storage = t.app.get<StoragePort>(STORAGE_PORT);
    const late = await storage.put({ workspaceId: ws, area: 'media', name: 'f' }, Buffer.from('x'), { contentType: 'x/y' });
    await bus.drain();
    events.length = 0;
    await t.app.get(IdentityPurgeJob).run();
    await bus.drain();
    expect(events).toContainEqual({ type: 'workspace.deleted', workspaceId: ws });
    await expect(storage.getForWorkspace(late, ws)).rejects.toMatchObject({ status: 404 });
  });
});
