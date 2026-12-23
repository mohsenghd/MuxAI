import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AUDIT_PORT,
  DIRECTORY_PORT,
  NOTIFICATION_PORT,
  type AuditPort,
  type CreatedApiKeyDto,
  type DirectoryPort,
  type NotificationPort,
  type Principal,
} from '@muxai/contracts';
import { LocalStorage, sanitizeFileName } from '../../src/common/storage/local-storage.ts';
import { ApiKeyVerifier } from '../../src/domains/identity/api-keys/api-key-verifier.ts';
import { createUser, createWorkspaceWith, login, startTestApp, uniqueEmail, type TestApp } from './helpers.ts';

describe('identity services', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('provisions idempotently, also under concurrency', async () => {
    const email = uniqueEmail('Seed');
    const id = `ws_${Date.now()}`;
    const users = await Promise.all(
      [1, 2, 3].map((n) => t.identity.ensureUser({ email, name: `n${n}`, password: `password-${n}` })),
    );
    expect(new Set(users.map((u) => u.id)).size).toBe(1);
    expect(users[0]?.email).toBe(email.toLowerCase());
    const again = await t.identity.ensureUser({ email, name: 'other', password: 'changed' });
    expect(again.passwordHash).toBe(users[0]?.passwordHash);

    await Promise.all([1, 2, 3].map(() => t.identity.ensureWorkspace({ id, name: 'Seed' })));
    expect(await t.db.workspace.count({ where: { id } })).toBe(1);
    const userId = users[0]?.id ?? '';
    await t.identity.ensureMembership({ workspaceId: id, userId, role: 'MEMBER' });
    await t.identity.ensureMembership({ workspaceId: id, userId, role: 'ADMIN' });
    const directory = t.app.get<DirectoryPort>(DIRECTORY_PORT);
    expect(await directory.listMembers(id)).toMatchObject([{ id: userId, role: 'ADMIN', status: 'ACTIVE' }]);
    expect(await directory.isActiveMember(id, userId)).toBe(true);
    expect(await directory.isActiveMember('nope', userId)).toBe(false);
  });

  it('knows whether an API key may still be used: active, revoked, expired, elsewhere, unknown', async () => {
    const owner = await createUser(t);
    const ws = await createWorkspaceWith(t, owner);
    const other = await createWorkspaceWith(t, await createUser(t));
    const admin = await login(t, owner);
    const KEYS = '/api/workspaces/current/api-keys';
    const create = async (body: object = {}) => {
      const res = await admin.request('POST', KEYS, { name: 'k', ...body });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<{ data: CreatedApiKeyDto }>().data;
    };
    const directory = t.app.get<DirectoryPort>(DIRECTORY_PORT);
    const lasting = (await create()).apiKey.id;
    const expiresAt = t.clock.now().getTime() + 3_600_000;
    const expiring = await create({ expiresAt: new Date(expiresAt).toISOString() });
    const revoked = (await create()).apiKey.id;

    for (const id of [lasting, expiring.apiKey.id, revoked]) expect(await directory.isApiKeyActive(ws, id)).toBe(true);
    expect(await directory.isApiKeyActive(other, lasting)).toBe(false);
    expect(await directory.isApiKeyActive(ws, 'nope')).toBe(false);
    expect((await admin.request('POST', `${KEYS}/${revoked}/revoke`)).statusCode).toBe(200);
    expect(await directory.isApiKeyActive(ws, revoked)).toBe(false);
    try {
      // To the millisecond as strict as request authentication.
      const now = vi.spyOn(t.clock, 'now');
      for (const [at, active] of [[expiresAt - 1, true], [expiresAt, false]] as const) {
        now.mockReturnValue(new Date(at));
        expect(await directory.isApiKeyActive(ws, expiring.apiKey.id)).toBe(active);
        expect((await t.app.get(ApiKeyVerifier).verify(expiring.secret)) !== null).toBe(active);
      }
      expect(await directory.isApiKeyActive(ws, lasting)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('keeps resellers to one level, in the service and in the database', async () => {
    const [reseller, customer, other] = await Promise.all(
      ['r', 'c', 'o'].map((name) => t.identity.ensureWorkspace({ name })),
    );
    if (!reseller || !customer || !other) throw new Error('setup');
    await expect(t.identity.linkCustomer(reseller.id, customer.id)).rejects.toMatchObject({ code: 'NOT_A_RESELLER' });
    await t.identity.setReseller(reseller.id, true);
    await t.identity.setReseller(other.id, true);
    await t.identity.linkCustomer(reseller.id, customer.id);
    await t.identity.linkCustomer(reseller.id, customer.id);
    await expect(t.identity.linkCustomer(other.id, customer.id)).rejects.toMatchObject({ code: 'ALREADY_LINKED' });
    await expect(t.identity.linkCustomer(reseller.id, other.id)).rejects.toMatchObject({ code: 'RESELLER_NESTING' });
    await expect(t.identity.linkCustomer(reseller.id, reseller.id)).rejects.toMatchObject({ code: 'RESELLER_NESTING' });
    await expect(t.identity.setReseller(customer.id, true)).rejects.toMatchObject({ code: 'RESELLER_NESTING' });
    await expect(t.identity.setReseller(reseller.id, false)).rejects.toMatchObject({ code: 'RESELLER_HAS_CUSTOMERS' });
    await expect(
      t.db.workspace.update({ where: { id: customer.id }, data: { isReseller: true } }),
    ).rejects.toThrow(/workspaces_reseller_one_level/);
    const directory = t.app.get<DirectoryPort>(DIRECTORY_PORT);
    expect((await directory.listResellerCustomers(reseller.id)).map((w) => w.id)).toEqual([customer.id]);
  });

  it('notifies active admins once per dedupe key and never an outsider', async () => {
    const admin = await createUser(t);
    const member = await createUser(t);
    const outsider = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, admin);
    await t.identity.ensureMembership({ workspaceId, userId: member.userId, role: 'MEMBER' });
    const port = t.app.get<NotificationPort>(NOTIFICATION_PORT);
    const input = { workspaceId, userId: null, kind: 'wallet.low_balance', params: { percent: 70 }, dedupeKey: 'low:70' };
    await Promise.all([port.notify(input), port.notify(input), port.notify(input)]);
    await port.notify({ workspaceId, userId: outsider.userId, kind: 'x' });
    const rows = await t.db.notification.findMany({ where: { workspaceId } });
    expect(rows.map((r) => [r.userId, r.kind, r.params])).toEqual([[admin.userId, 'wallet.low_balance', { percent: 70 }]]);
  });

  it('writes audit entries inside the transaction it is given, and on its own without one', async () => {
    const audit = t.app.get<AuditPort>(AUDIT_PORT);
    const [inside, outside, committed] = [uniqueEmail('in'), uniqueEmail('out'), uniqueEmail('committed')];
    const entry = (targetId: string) => ({ principal: null, workspaceId: null, action: 'test', targetType: 'test', targetId });
    await expect(
      t.db.$transaction(async (transaction) => {
        await audit.record(entry(inside), { transaction });
        await audit.record(entry(outside));
        expect(await transaction.auditLogEntry.count({ where: { targetId: inside } })).toBe(1);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    await t.db.$transaction((transaction) => audit.record(entry(committed), { transaction }));
    const count = (targetId: string) => t.db.auditLogEntry.count({ where: { targetId } });
    expect([await count(inside), await count(outside), await count(committed)]).toEqual([0, 1, 1]);
  });

  it('strips secrets and serializes bigint in audit metadata', async () => {
    const audit = t.app.get<AuditPort>(AUDIT_PORT);
    const targetId = uniqueEmail('target');
    await audit.record({
      principal: null,
      workspaceId: null,
      action: 'test',
      targetType: 'test',
      targetId,
      metadata: { amount: 10n, credentials: 'sk-live', nested: { password: 'p', note: 'mux_abcdefghijklmnop_1234567890123456789' } },
    });
    const row = await t.db.auditLogEntry.findFirstOrThrow({ where: { targetId } });
    expect(row.actorType).toBe('SYSTEM');
    expect(row.metadata).toEqual({
      amount: '10',
      credentials: '[redacted]',
      nested: { password: '[redacted]', note: 'mux_abcdefghijklmnop_[redacted]' },
    });
  });
});

describe('local storage', () => {
  let dir: string;
  let storage: LocalStorage;
  const as = (workspaceId: string): Principal => ({ kind: 'api_key', apiKeyId: 'k', workspaceId, ownerUserId: null });

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'muxai-orion-'));
    storage = new LocalStorage({ STORAGE_DIR: dir } as never);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips buffers and streams under the workspace prefix with random names', async () => {
    const stored = await storage.put(
      { workspaceId: 'ws_a', area: 'documents', name: '..\\..\\evil/../report.pdf' },
      new TextEncoder().encode('hello'),
      { contentType: 'application/pdf' },
    );
    expect(stored).toMatchObject({ size: 5, originalName: 'report.pdf', contentType: 'application/pdf' });
    expect(await readdir(path.join(dir, 'ws_a', 'documents'))).toEqual([stored.objectId]);
    expect(await text(await storage.get(stored, as('ws_a')))).toBe('hello');
    const streamed = await storage.put({ workspaceId: 'ws_a', area: 'media', name: 'a' }, Readable.from(['ab', 'c']), {
      contentType: 'text/plain',
    });
    expect(await text(await storage.getForWorkspace(streamed, 'ws_a'))).toBe('abc');
  });

  it('hides objects from other workspaces and refuses path traversal', async () => {
    const stored = await storage.put({ workspaceId: 'ws_a', area: 'payments', name: 'x' }, new Uint8Array([1]), {
      contentType: 'image/png',
    });
    await expect(storage.get(stored, as('ws_b'))).rejects.toMatchObject({ status: 404 });
    await expect(storage.get({ ...stored, workspaceId: 'ws_b' }, as('ws_b'))).rejects.toMatchObject({ status: 404 });
    await expect(storage.delete(stored, as('ws_b'))).rejects.toMatchObject({ status: 404 });
    for (const bad of [
      { ...stored, objectId: '../../ws_b/payments/x' },
      { ...stored, area: '../ws_b' as never },
    ]) {
      await expect(storage.get(bad, as('ws_a'))).rejects.toMatchObject({ status: 404 });
    }
    await expect(
      storage.put({ workspaceId: '../up', area: 'media', name: 'x' }, new Uint8Array(1), { contentType: 'a/b' }),
    ).rejects.toThrow(/invalid storage key/);
    await storage.delete(stored, as('ws_a'));
    await expect(storage.get(stored, as('ws_a'))).rejects.toMatchObject({ status: 404 });
  });

  it('rejects truncated uploads and leaves no partial file', async () => {
    const body = Object.assign(Readable.from(['partial']), { truncated: true });
    await expect(
      storage.put({ workspaceId: 'ws_t', area: 'media', name: 'x' }, body, { contentType: 'a/b' }),
    ).rejects.toMatchObject({ status: 413 });
    expect(await readdir(path.join(dir, 'ws_t', 'media'))).toEqual([]);
  });

  it('sanitizes file names', () => {
    expect(sanitizeFileName('C:\\x\\گزارش "1".pdf')).toBe('گزارش 1.pdf');
    expect(sanitizeFileName('\u0000/')).toBe('file');
  });
});
