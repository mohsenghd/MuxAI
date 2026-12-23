// Operator administration, reseller customers, audit views, notifications and access requests.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DIRECTORY_PORT,
  EVENT_BUS,
  NOTIFICATION_PORT,
  type AdminWorkspaceDto,
  type AuditEntryDto,
  type DirectoryPort,
  type DomainEvent,
  type NotificationPort,
} from '@muxai/contracts';
import type { InProcessEventBus } from '../../src/common/events/in-process-event-bus.ts';
import { ApiKeyVerifier } from '../../src/domains/identity/api-keys/api-key-verifier.ts';
import { ATTEMPT_POLICIES } from '../../src/domains/identity/auth/attempt-limiter.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  publicPost,
  randomIp,
  startTestApp,
  tokenOf,
  uniqueEmail,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

const WORKSPACES = '/api/admin/workspaces';
const CUSTOMERS = '/api/reseller/customers';
const PASSWORD = 'a-good-password';

describe('operator and reseller administration', () => {
  let t: TestApp;
  let op: SessionClient;
  const events: DomainEvent[] = [];

  beforeAll(async () => {
    t = await startTestApp();
    op = await login(t, await createUser(t, { isPlatformOperator: true }));
    const bus = t.app.get<InProcessEventBus>(EVENT_BUS);
    for (const type of ['workspace.suspended', 'workspace.created'] as const) bus.subscribe(type, (e) => void events.push(e));
  });
  afterAll(async () => {
    await t.app.close();
  });

  const newWorkspace = async (extra: object = {}) => {
    const res = await op.request('POST', WORKSPACES, { name: 'Acme', adminEmail: uniqueEmail(), ...extra });
    if (res.statusCode !== 201) throw new Error(res.body);
    return res.json().data as { workspace: AdminWorkspaceDto; adminInvitation: { inviteUrl: string } };
  };
  const code = (res: { json: () => { error: { code: string } } }) => res.json().error.code;
  const adminOf = async (workspaceId: string) => login(t, await addMember(t, workspaceId, 'ADMIN'));

  it('creates a workspace whose invited admin can take over', async () => {
    const { workspace, adminInvitation } = await newWorkspace();
    expect(workspace).toMatchObject({ status: 'ACTIVE', isReseller: false, reseller: null, memberCount: 0 });
    await t.app.get<InProcessEventBus>(EVENT_BUS).drain();
    expect(events).toContainEqual({ type: 'workspace.created', workspaceId: workspace.id });
    const res = await publicPost(t, '/api/public/invitations/accept', {
      token: tokenOf(adminInvitation.inviteUrl),
      name: 'First Admin',
      password: PASSWORD,
    });
    expect(res.json().data.memberships).toMatchObject([{ workspaceId: workspace.id, role: 'ADMIN' }]);
    const detail = (await op.request('GET', `${WORKSPACES}/${workspace.id}`)).json().data;
    expect(detail.members).toHaveLength(1);
    expect(detail.openInvitations).toEqual([]);
    expect((await op.request('GET', `${WORKSPACES}/missing`)).statusCode).toBe(404);
  });

  it('pages through workspaces without gaps or repeats, also with equal timestamps', async () => {
    const tag = `page-${Date.now()}`;
    const createdAt = new Date();
    await t.db.workspace.createMany({ data: Array.from({ length: 5 }, () => ({ name: tag, createdAt })) });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = `search=${tag}&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = (await op.request('GET', `${WORKSPACES}?${query}`)).json<{
        data: AdminWorkspaceDto[];
        nextCursor: string | null;
      }>();
      seen.push(...page.data.map((w) => w.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect((await op.request('GET', `${WORKSPACES}?cursor=garbage`)).statusCode).toBe(400);
  });

  it('suspends a workspace: sessions and keys stop at once, and work again after reactivation', async () => {
    const { workspace } = await newWorkspace();
    const admin = await adminOf(workspace.id);
    const { secret } = (await admin.request('POST', '/api/workspaces/current/api-keys', { name: 'k' })).json().data;
    const verifier = t.app.get(ApiKeyVerifier);

    expect((await op.request('POST', `${WORKSPACES}/${workspace.id}/suspend`)).json().data.status).toBe('SUSPENDED');
    await op.request('POST', `${WORKSPACES}/${workspace.id}/suspend`);
    expect((await admin.request('GET', '/api/workspaces/current')).statusCode).toBe(403);
    expect(await verifier.verify(secret)).toBeNull();
    await t.app.get<InProcessEventBus>(EVENT_BUS).drain();
    expect(events.filter((e) => e.type === 'workspace.suspended')).toEqual([
      { type: 'workspace.suspended', workspaceId: workspace.id },
    ]);

    await op.request('POST', `${WORKSPACES}/${workspace.id}/reactivate`);
    expect(await verifier.verify(secret)).not.toBeNull();
    expect((await admin.request('GET', '/api/workspaces/current')).statusCode).toBe(200);
  });

  it('enforces the one-level reseller structure', async () => {
    const [r1, r2] = [(await newWorkspace({ isReseller: true })).workspace, (await newWorkspace({ isReseller: true })).workspace];
    const customer = (await newWorkspace()).workspace;
    const plain = (await newWorkspace()).workspace;
    const link = (id: string, resellerWorkspaceId: string) =>
      op.request('POST', `${WORKSPACES}/${id}/link-reseller`, { resellerWorkspaceId });
    const setReseller = (id: string, enabled: boolean) => op.request('POST', `${WORKSPACES}/${id}/reseller`, { enabled });

    expect((await link(customer.id, r1.id)).json().data.reseller.id).toBe(r1.id);
    expect((await link(customer.id, r1.id)).statusCode).toBe(200);
    expect(code(await link(customer.id, r2.id))).toBe('ALREADY_LINKED');
    expect(code(await link(r2.id, r1.id))).toBe('RESELLER_NESTING');
    expect(code(await link(r1.id, r1.id))).toBe('RESELLER_NESTING');
    expect(code(await link(plain.id, customer.id))).toBe('NOT_A_RESELLER');
    expect((await link(plain.id, 'missing')).statusCode).toBe(404);
    expect(code(await setReseller(customer.id, true))).toBe('RESELLER_NESTING');
    expect(code(await setReseller(r1.id, false))).toBe('RESELLER_HAS_CUSTOMERS');
    const both = { name: 'x', adminEmail: uniqueEmail(), isReseller: true, resellerWorkspaceId: r1.id };
    expect((await op.request('POST', WORKSPACES, both)).statusCode).toBe(400);

    // Opposite links at the same time cannot produce a cycle.
    await Promise.all([link(r1.id, r2.id), link(r2.id, r1.id)]);
    expect(await t.db.workspace.count({ where: { isReseller: true, resellerWorkspaceId: { not: null } } })).toBe(0);

    expect((await op.request('POST', `${WORKSPACES}/${customer.id}/unlink-reseller`)).json().data.reseller).toBeNull();
    expect((await setReseller(r1.id, false)).json().data.isReseller).toBe(false);
  });

  it('lets a reseller onboard customers but not look inside or touch foreign ones', async () => {
    const reseller = (await newWorkspace({ isReseller: true })).workspace;
    const admin = await adminOf(reseller.id);
    const created = await admin.request('POST', CUSTOMERS, { name: 'Customer', adminEmail: uniqueEmail() });
    expect(created.statusCode).toBe(201);
    const { customer, adminInvitation } = created.json().data;
    expect((await admin.request('GET', CUSTOMERS)).json().data).toEqual([customer]);
    const directory = t.app.get<DirectoryPort>(DIRECTORY_PORT);
    expect((await directory.listResellerCustomers(reseller.id)).map((c) => c.id)).toEqual([customer.id]);

    // A lost link can be replaced until somebody joined; the old one dies.
    const reinvite = () => admin.request('POST', `${CUSTOMERS}/${customer.id}/admin-invitation`, { email: uniqueEmail() });
    const replacement = (await reinvite()).json().data;
    const accept = (inviteUrl: string) =>
      publicPost(t, '/api/public/invitations/accept', { token: tokenOf(inviteUrl), name: 'C', password: PASSWORD });
    expect((await accept(adminInvitation.inviteUrl)).statusCode).toBe(400);
    expect((await accept(replacement.inviteUrl)).statusCode).toBe(200);
    expect(code(await reinvite())).toBe('CUSTOMER_ALREADY_ONBOARDED');

    // Customer data: the list has no members or keys, and the workspace cannot be entered.
    expect(Object.keys((await admin.request('GET', CUSTOMERS)).json().data[0]).sort()).toEqual([
      'adminMail', // delivery state of the reseller's own invitation, no address
      'createdAt',
      'id',
      'name',
      'status',
    ]);
    expect((await admin.request('POST', '/api/me/active-workspace', { workspaceId: customer.id })).statusCode).toBe(404);
    expect((await admin.request('GET', `${WORKSPACES}/${customer.id}`)).statusCode).toBe(403);
    const linkOther = { resellerWorkspaceId: reseller.id };
    expect((await admin.request('POST', `${WORKSPACES}/${customer.id}/link-reseller`, linkOther)).statusCode).toBe(403);

    const foreign = (await newWorkspace()).workspace;
    const res = await admin.request('POST', `${CUSTOMERS}/${foreign.id}/admin-invitation`, { email: uniqueEmail() });
    expect(res.statusCode).toBe(404);

    // Members of the reseller and admins of ordinary workspaces have no reseller surface.
    const member = await login(t, await addMember(t, reseller.id));
    expect((await member.request('GET', CUSTOMERS)).statusCode).toBe(403);
    const outsider = await adminOf(foreign.id);
    expect((await outsider.request('POST', CUSTOMERS, { name: 'x', adminEmail: uniqueEmail() })).statusCode).toBe(403);
  });

  it('grants and revokes operators but keeps the last one', async () => {
    const other = await createUser(t);
    const toggle = (id: string, enabled: boolean) => op.request('POST', `/api/admin/users/${id}/operator`, { enabled });
    expect((await toggle(other.userId, true)).json().data.isPlatformOperator).toBe(true);
    const otherSession = await login(t, other);
    expect((await otherSession.request('GET', WORKSPACES)).statusCode).toBe(200);
    expect((await toggle(other.userId, false)).statusCode).toBe(200);
    expect((await otherSession.request('GET', WORKSPACES)).statusCode).toBe(403);
    expect((await toggle('missing', true)).statusCode).toBe(404);

    // Suites share the database: stand down everybody else for the last-operator check.
    const me = op.me.user.id;
    await t.db.user.updateMany({ where: { id: { not: me }, isPlatformOperator: true }, data: { isPlatformOperator: false } });
    expect(code(await toggle(me, false))).toBe('LAST_OPERATOR');
    await toggle(other.userId, true);
    const results = await Promise.all([
      toggle(other.userId, false),
      otherSession.request('POST', `/api/admin/users/${me}/operator`, { enabled: false }),
    ]);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await t.db.user.count({ where: { isPlatformOperator: true } })).toBe(1);
    await t.db.user.update({ where: { id: me }, data: { isPlatformOperator: true } });
  });

  it('searches users with their memberships and never returns password hashes', async () => {
    const user = await createUser(t);
    const ws = await createWorkspaceWith(t, user);
    const res = await op.request('GET', `/api/admin/users?search=${user.email.toUpperCase()}`);
    expect(res.json().data).toMatchObject([{ id: user.userId, memberships: [{ workspaceId: ws, role: 'ADMIN' }] }]);
    expect(res.body).not.toContain('argon2');
    expect(res.body).not.toContain('passwordHash');
  });

  it('shows a workspace its own trail, with platform staff anonymous', async () => {
    const { workspace } = await newWorkspace();
    const admin = await adminOf(workspace.id);
    await admin.request('PATCH', '/api/workspaces/current', { name: 'Renamed' });
    await op.request('POST', `${WORKSPACES}/${workspace.id}/suspend`);
    await op.request('POST', `${WORKSPACES}/${workspace.id}/reactivate`);
    await t.db.auditLogEntry.create({
      data: { workspaceId: workspace.id, actorType: 'SYSTEM', action: 'pricing.probe', targetType: 'x', metadata: { cost: '1' } },
    });

    const AUDIT = '/api/workspaces/current/audit';
    const res = await admin.request('GET', `${AUDIT}?limit=100`);
    const entries = res.json<{ data: AuditEntryDto[] }>().data;
    expect(entries.every((e) => e.workspaceId === workspace.id)).toBe(true);
    expect(entries.find((e) => e.action === 'workspace.suspended')).toMatchObject({
      actor: { type: 'PLATFORM', id: null, name: null },
      ip: null,
    });
    expect(entries.find((e) => e.action === 'workspace.updated')?.actor.id).toBe(admin.me.user.id);
    expect(entries.find((e) => e.action === 'pricing.probe')?.metadata).toBeNull();
    expect(res.body).not.toContain(op.me.user.id);
    expect((await admin.request('GET', `${AUDIT}?actorId=${op.me.user.id}`)).json().data).toEqual([]);
    const filtered = (await admin.request('GET', `${AUDIT}?action=workspace.&limit=1`)).json();
    expect(filtered.data).toHaveLength(1);
    expect(filtered.nextCursor).not.toBeNull();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    expect((await admin.request('GET', `${AUDIT}?from=${future}`)).json().data).toEqual([]);

    const all = (await op.request('GET', `/api/admin/audit?workspaceId=${workspace.id}&limit=100`)).json<{
      data: AuditEntryDto[];
    }>().data;
    expect(all.find((e) => e.action === 'workspace.suspended')?.actor).toMatchObject({ type: 'USER', id: op.me.user.id });
    expect(all.find((e) => e.action === 'pricing.probe')?.metadata).toEqual({ cost: '1' });
  });

  it('reads and acknowledges notifications', async () => {
    const { workspace } = await newWorkspace();
    const admin = await adminOf(workspace.id);
    const notifications = t.app.get<NotificationPort>(NOTIFICATION_PORT);
    for (const kind of ['a', 'b', 'c']) {
      await notifications.notify({ workspaceId: workspace.id, userId: null, kind, params: { n: 1 } });
    }
    const count = async () => (await admin.request('GET', '/api/notifications/unread-count')).json().data.count;
    expect(await count()).toBe(3);
    const [first] = (await admin.request('GET', '/api/notifications')).json().data;
    expect(first).toMatchObject({ params: { n: 1 }, readAt: null });
    expect((await admin.request('POST', `/api/notifications/${first.id}/read`)).json().data.readAt).not.toBeNull();
    expect(await count()).toBe(2);
    expect((await admin.request('GET', '/api/notifications?unread=true')).json().data).toHaveLength(2);
    expect((await admin.request('POST', '/api/notifications/read-all')).json().data).toEqual({ updated: 2 });
    expect(await count()).toBe(0);
  });

  it('takes access requests from the public, creates no account and limits them', async () => {
    const URL = '/api/public/access-requests';
    const email = uniqueEmail();
    const ip = randomIp();
    const body = { company: 'Acme', name: 'Sara', email, message: '<b>hi</b>' };
    expect((await publicPost(t, URL, body, ip)).json()).toEqual({ data: { ok: true } });
    expect(await t.db.user.count({ where: { email } })).toBe(0);
    expect((await publicPost(t, URL, { ...body, email: 'nope' }, ip)).statusCode).toBe(400);

    const list = (await op.request('GET', '/api/admin/access-requests?status=NEW&limit=100')).json().data as {
      id: string;
      email: string;
    }[];
    const id = list.find((r) => r.email === email)?.id;
    const handle = () => op.request('POST', `/api/admin/access-requests/${id}/handle`);
    expect((await handle()).json().data.status).toBe('HANDLED');
    expect((await handle()).statusCode).toBe(200);
    expect(await t.db.auditLogEntry.count({ where: { action: 'access_request.handled', targetId: id ?? '' } })).toBe(1);

    for (let i = 1; i < ATTEMPT_POLICIES.access_request.perIp; i += 1) {
      expect((await publicPost(t, URL, { ...body, email: uniqueEmail() }, ip)).statusCode).toBe(201);
    }
    expect((await publicPost(t, URL, { ...body, email: uniqueEmail() }, ip)).statusCode).toBe(429);
  });
});
