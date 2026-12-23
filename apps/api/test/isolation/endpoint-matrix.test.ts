// Acceptance Test B (workspace isolation), complete identity surface. Every endpoint that takes an
// ID is called with an ID of the other workspace, then compared with a made-up ID: the answers must
// be the same 404, and nothing may have changed.
import { Readable } from 'node:stream';
import { RequestMethod, type Type } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_PORT,
  STORAGE_PORT,
  type NotificationPort,
  type SessionPrincipal,
  type StoragePort,
  type StoredObject,
} from '@muxai/contracts';
import { IdentityDomainModule } from '../../src/domains/identity/identity.module.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  uniqueEmail,
  type Actor,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const WS = '/api/workspaces/current';

const ADMIN_ROUTES: [Method, string, object?][] = [
  ['PATCH', WS, { name: 'hijacked' }],
  ['GET', `${WS}/members`],
  ['PATCH', `${WS}/members/x`, { role: 'ADMIN' }],
  ['POST', `${WS}/members/x/suspend`],
  ['POST', `${WS}/members/x/reactivate`],
  ['DELETE', `${WS}/members/x`],
  ['GET', `${WS}/invitations`],
  ['POST', `${WS}/invitations`, { email: 'x@example.test' }],
  ['POST', `${WS}/invitations/x/resend`],
  ['POST', `${WS}/invitations/x/revoke`],
  ['GET', `${WS}/api-keys`],
  ['POST', `${WS}/api-keys`, { name: 'x' }],
  ['PATCH', `${WS}/api-keys/x`, { name: 'x' }],
  ['POST', `${WS}/api-keys/x/rotate`],
  ['POST', `${WS}/api-keys/x/revoke`],
  ['GET', `${WS}/deletion`],
  ['POST', `${WS}/deletion`, { confirmName: 'x' }],
  ['DELETE', `${WS}/deletion`],
  ['GET', `${WS}/audit`],
  ['GET', '/api/dev/mailbox'],
];
const RESELLER_ROUTES: [Method, string, object?][] = [
  ['GET', '/api/reseller/customers'],
  ['POST', '/api/reseller/customers', { name: 'x', adminEmail: 'x@example.test' }],
  ['POST', '/api/reseller/customers/x/admin-invitation', { email: 'x@example.test' }],
];
const OPERATOR_ROUTES: [Method, string, object?][] = [
  ['GET', '/api/admin/workspaces'],
  ['POST', '/api/admin/workspaces', { name: 'x', adminEmail: 'x@example.test' }],
  ['GET', '/api/admin/workspaces/x'],
  ['POST', '/api/admin/workspaces/x/suspend'],
  ['POST', '/api/admin/workspaces/x/reactivate'],
  ['POST', '/api/admin/workspaces/x/reseller', { enabled: true }],
  ['POST', '/api/admin/workspaces/x/link-reseller', { resellerWorkspaceId: 'x' }],
  ['POST', '/api/admin/workspaces/x/unlink-reseller'],
  ['POST', '/api/admin/workspaces/x/admin-invitation', { email: 'x@example.test' }],
  ['GET', '/api/admin/users'],
  ['POST', '/api/admin/users/x/operator', { enabled: true }],
  ['POST', '/api/admin/users/x/password-reset'],
  ['POST', '/api/admin/users/x/second-factor/reset'],
  ['POST', '/api/admin/users/x/delete', { confirmEmail: 'x@example.test' }],
  ['GET', '/api/admin/deletion-requests'],
  ['POST', '/api/admin/workspaces/x/delete', { confirmName: 'x' }],
  ['GET', '/api/admin/audit'],
  ['GET', '/api/admin/access-requests'],
  ['POST', '/api/admin/access-requests/x/handle'],
];

interface Side {
  owner: Actor;
  session: SessionClient;
  ws: string;
  memberId: string;
  invitationId: string;
  apiKeyId: string;
  secret: string;
  sessionId: string;
  notificationId: string;
  file: StoredObject;
}

describe('Test B: every identity endpoint across workspaces', () => {
  let t: TestApp;
  let a: Side;
  let b: Side;

  async function build(): Promise<Side> {
    const owner = await createUser(t);
    const ws = await createWorkspaceWith(t, owner);
    const session = await login(t, owner);
    const member = await addMember(t, ws);
    const invitation = await session.request('POST', `${WS}/invitations`, { email: uniqueEmail() });
    const key = (await session.request('POST', `${WS}/api-keys`, { name: 'k' })).json().data;
    await t.app.get<NotificationPort>(NOTIFICATION_PORT).notify({ workspaceId: ws, userId: owner.userId, kind: 'k' });
    const file = await t.app
      .get<StoragePort>(STORAGE_PORT)
      .put({ workspaceId: ws, area: 'documents', name: 'secret.txt' }, Buffer.from(`file of ${ws}`), { contentType: 'text/plain' });
    return {
      owner,
      session,
      ws,
      memberId: member.userId,
      invitationId: invitation.json().data.invitation.id,
      apiKeyId: key.apiKey.id,
      secret: key.secret,
      sessionId: (await t.db.session.findFirstOrThrow({ where: { userId: owner.userId } })).id,
      notificationId: (await t.db.notification.findFirstOrThrow({ where: { workspaceId: ws } })).id,
      file,
    };
  }

  /** Everything A might damage in B. */
  const snapshot = async (side: Side) => {
    const where = { workspaceId: side.ws };
    const order = { orderBy: { id: 'asc' } } as const;
    return JSON.stringify(
      [
        await t.db.workspace.findUnique({ where: { id: side.ws } }),
        await t.db.membership.findMany({ where, ...order }),
        await t.db.invitation.findMany({ where, ...order }),
        await t.db.apiKey.findMany({ where, ...order }),
        await t.db.notification.findMany({ where, ...order }),
        await t.db.session.findMany({ where: { userId: side.owner.userId }, ...order, select: { id: true, revokedAt: true } }),
        await t.db.auditLogEntry.count({ where }),
      ],
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    );
  };

  beforeAll(async () => {
    t = await startTestApp({ env: { MUXAI_MODE: 'demo' } });
    a = await build();
    b = await build();
  });
  afterAll(async () => {
    await t.app.close();
  });

  const byId = (side: Side): [Method, string, object?][] => [
    ['PATCH', `${WS}/members/${side.memberId}`, { role: 'ADMIN' }],
    ['POST', `${WS}/members/${side.memberId}/suspend`],
    ['POST', `${WS}/members/${side.memberId}/reactivate`],
    ['DELETE', `${WS}/members/${side.memberId}`],
    ['POST', `${WS}/invitations/${side.invitationId}/resend`],
    ['POST', `${WS}/invitations/${side.invitationId}/revoke`],
    ['PATCH', `${WS}/api-keys/${side.apiKeyId}`, { name: 'hijacked' }],
    ['POST', `${WS}/api-keys/${side.apiKeyId}/rotate`],
    ['POST', `${WS}/api-keys/${side.apiKeyId}/revoke`],
    ['POST', `/api/me/sessions/${side.sessionId}/revoke`],
    ['POST', `/api/notifications/${side.notificationId}/read`],
  ];
  const missing = (side: Side): Side => ({
    ...side,
    memberId: 'nope',
    invitationId: 'nope',
    apiKeyId: 'nope',
    sessionId: 'nope',
    notificationId: 'nope',
  });

  it("answers 404 on the other workspace's IDs, exactly as for unknown IDs, and changes nothing", async () => {
    const before = await snapshot(b);
    const unknown = byId(missing(b));
    for (const [i, [method, url, body]] of byId(b).entries()) {
      const res = await a.session.request(method, url, body, { 'x-workspace-id': b.ws });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      const [, unknownUrl] = unknown[i] ?? ['GET', ''];
      expect(res.json(), url).toEqual((await a.session.request(method, unknownUrl, body)).json());
    }
    const switchTo = await a.session.request('POST', '/api/me/active-workspace', { workspaceId: b.ws });
    expect(switchTo.statusCode).toBe(404);
    expect(await snapshot(b)).toBe(before);
  });

  it('gives an API key no access to any session endpoint, own or foreign', async () => {
    const before = await snapshot(b);
    for (const [method, url, body] of [...byId(b), ...byId(a), ...ADMIN_ROUTES, ...RESELLER_ROUTES, ...OPERATOR_ROUTES]) {
      const res = await t.app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${a.secret}`, origin: t.env.WEB_ORIGIN },
        ...(body ? { payload: body } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
    expect(await snapshot(b)).toBe(before);
  });

  it("never lists the other workspace's data, whatever the client claims", async () => {
    const foreign = [b.ws, b.memberId, b.owner.userId, b.owner.email, b.invitationId, b.apiKeyId, b.sessionId, b.notificationId];
    for (const url of [
      WS,
      `${WS}/members`,
      `${WS}/invitations`,
      `${WS}/api-keys`,
      `${WS}/audit`,
      '/api/me/sessions',
      '/api/notifications',
      '/api/dev/mailbox',
    ]) {
      const res = await a.session.request('GET', `${url}?workspaceId=${b.ws}&userId=${b.owner.userId}`, undefined, {
        'x-workspace-id': b.ws,
      });
      expect(res.statusCode, url).toBe(200);
      for (const id of foreign) expect(res.body, url).not.toContain(id);
    }
    const byActor = await a.session.request('GET', `${WS}/audit?actorId=${b.owner.userId}`);
    expect(byActor.json().data).toEqual([]);
  });

  it('does not show notifications of a colleague or of another workspace of the same person', async () => {
    const member = await addMember(t, a.ws);
    const colleague = await login(t, member);
    expect((await colleague.request('GET', '/api/notifications')).json().data).toEqual([]);
    expect((await colleague.request('POST', `/api/notifications/${a.notificationId}/read`)).statusCode).toBe(404);

    const second = await createWorkspaceWith(t, a.owner);
    const session = await login(t, a.owner);
    await session.request('POST', '/api/me/active-workspace', { workspaceId: second });
    expect((await session.request('GET', '/api/notifications')).json().data).toEqual([]);
    expect((await session.request('POST', `/api/notifications/${a.notificationId}/read`)).statusCode).toBe(404);
  });

  it('refuses an owner from another workspace on key create and update', async () => {
    for (const [method, url] of [
      ['POST', `${WS}/api-keys`],
      ['PATCH', `${WS}/api-keys/${a.apiKeyId}`],
    ] as const) {
      const res = await a.session.request(method, url, { name: 'k', ownerUserId: b.memberId });
      expect(res.json().error.code).toBe('OWNER_NOT_A_MEMBER');
    }
  });

  it('serves stored objects to their own workspace only', async () => {
    const storage = t.app.get<StoragePort>(STORAGE_PORT);
    const principalA: SessionPrincipal = {
      kind: 'session',
      userId: a.owner.userId,
      sessionId: a.sessionId,
      workspaceId: a.ws,
      role: 'ADMIN',
      isPlatformOperator: false,
      workspaceIsReseller: false,
    };
    const keyA = { kind: 'api_key', apiKeyId: a.apiKeyId, workspaceId: a.ws, ownerUserId: null } as const;
    const read = async (stream: NodeJS.ReadableStream) =>
      Buffer.concat(await Readable.from(stream).toArray()).toString('utf8');
    for (const principal of [principalA, keyA]) {
      expect(await read(await storage.get(a.file, principal))).toBe(`file of ${a.ws}`);
      await expect(storage.get(b.file, principal)).rejects.toMatchObject({ status: 404 });
      await expect(storage.delete(b.file, principal)).rejects.toMatchObject({ status: 404 });
    }
    await expect(storage.getForWorkspace(b.file, a.ws)).rejects.toMatchObject({ status: 404 });
    expect(await read(await storage.getForWorkspace(b.file, b.ws))).toBe(`file of ${b.ws}`);
  });

  it('keeps members out of admin, reseller and operator routes', async () => {
    const member = await login(t, await addMember(t, a.ws));
    for (const [method, url, body] of [...ADMIN_ROUTES, ...RESELLER_ROUTES, ...OPERATOR_ROUTES]) {
      expect((await member.request(method, url, body)).statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('keeps workspace admins, also of resellers, out of operator routes', async () => {
    const owner = await createUser(t);
    const ws = await createWorkspaceWith(t, owner);
    await t.identity.setReseller(ws, true);
    const reseller = await login(t, owner);
    for (const [method, url, body] of OPERATOR_ROUTES) {
      for (const session of [a.session, reseller]) {
        expect((await session.request(method, url, body)).statusCode, `${method} ${url}`).toBe(403);
      }
    }
  });

  it('gives an operator without membership no workspace surface', async () => {
    const operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    for (const [method, url, body] of [...ADMIN_ROUTES, ...RESELLER_ROUTES]) {
      if (url === '/api/dev/mailbox') continue; // operators read the whole demo mailbox by design
      expect((await operator.request(method, url, body)).statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('answers 401 without credentials everywhere', async () => {
    for (const [method, url, body] of [...byId(b), ...ADMIN_ROUTES, ...RESELLER_ROUTES, ...OPERATOR_ROUTES]) {
      const res = await t.app.inject({ method, url, ...(body ? { payload: body } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('covers every identity route that takes an ID', () => {
    // A new route with a parameter fails here until it is added to the lists above.
    const tested = new Set(
      [...byId(missing(a)), ...ADMIN_ROUTES, ...RESELLER_ROUTES, ...OPERATOR_ROUTES].map(
        ([method, url]) => `${method} ${url.replace(/\/(nope|x)(?=\/|$)/, '/:id')}`,
      ),
    );
    const controllers = Reflect.getMetadata('controllers', IdentityDomainModule) as Type[];
    const withParams = controllers.flatMap((controller) => {
      const base = Reflect.getMetadata('path', controller) as string;
      return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
        const handler = (controller.prototype as Record<string, object>)[name] as object;
        const path = Reflect.getMetadata('path', handler) as string | undefined;
        const method = RequestMethod[Reflect.getMetadata('method', handler) as number];
        return path?.includes(':') ? [`${method} /${base}/${path.replace(/:\w+/, ':id')}`] : [];
      });
    });
    expect(withParams.length).toBeGreaterThan(20);
    expect(withParams.filter((route) => !tested.has(route))).toEqual([]);
  });
});
