// H7: no usable CSRF secret in the database; profile edits and workspace switches leave a trail.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '@muxai/contracts';
import { IdentityPurgeJob } from '../../src/domains/identity/jobs/purge.job.ts';
import { createUser, createWorkspaceWith, login, SessionClient, startTestApp, type TestApp } from './helpers.ts';

describe('CSRF tokens and account audit', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });
  const sessionOf = (userId: string) => t.db.session.findFirstOrThrow({ where: { userId } });
  const audits = (userId: string, action: string) =>
    t.db.auditLogEntry.findMany({ where: { actorId: userId, action }, orderBy: { occurredAt: 'asc' } });

  it('stores nothing that passes the check', async () => {
    const actor = await createUser(t);
    const session = await login(t, actor);
    const row = await sessionOf(actor.userId);
    expect(row.csrfSecret).toBe('');
    expect(JSON.stringify(row)).not.toContain(session.me.csrfToken);
    for (const guess of ['', row.id, row.tokenHash, row.csrfSecret])
      expect((await session.request('PATCH', '/api/me', {}, { [CSRF_HEADER]: guess })).statusCode).toBe(403);
    expect((await session.request('PATCH', '/api/me', {})).statusCode).toBe(200);
    expect((await session.request('GET', '/api/me')).json().data.csrfToken).toBe(session.me.csrfToken);
  });

  it('keeps pages working that were opened before the upgrade', async () => {
    const actor = await createUser(t);
    const session = await login(t, actor);
    const old = `old-${randomUUID()}`;
    await t.db.session.updateMany({ where: { userId: actor.userId }, data: { csrfSecret: old } });
    const page = new SessionClient(t, session.token, { ...session.me, csrfToken: old });
    expect((await page.request('PATCH', '/api/me', {})).statusCode).toBe(200);
    // The purge job takes the readable token away; the page still works, the stored value does not.
    await t.app.get(IdentityPurgeJob).run();
    await t.app.get(IdentityPurgeJob).run();
    const { csrfSecret } = await sessionOf(actor.userId);
    expect(csrfSecret).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await page.request('PATCH', '/api/me', {})).statusCode).toBe(200);
    expect((await page.request('PATCH', '/api/me', {}, { [CSRF_HEADER]: csrfSecret })).statusCode).toBe(403);
    expect((await session.request('PATCH', '/api/me', {})).statusCode).toBe(200);
  });

  it('accepts tokens of the previous pepper during a rotation', async () => {
    const actor = await createUser(t);
    const session = await login(t, actor);
    const env = { API_KEY_PEPPER: 'n'.repeat(40), API_KEY_PEPPER_PREVIOUS: t.env.API_KEY_PEPPER };
    const [during, after] = [await startTestApp({ env }), await startTestApp({ env: { API_KEY_PEPPER: 'n'.repeat(40) } })];
    try {
      const open = (app: TestApp) => new SessionClient(app, session.token, session.me);
      expect((await open(during).request('PATCH', '/api/me', {})).statusCode).toBe(200);
      expect((await open(after).request('PATCH', '/api/me', {})).statusCode).toBe(403);
      expect((await open(during).request('GET', '/api/me')).json().data.csrfToken).not.toBe(session.me.csrfToken);
    } finally {
      await during.app.close();
      await after.app.close();
    }
  });

  it('records which profile fields changed, never the values', async () => {
    const actor = await createUser(t);
    const session = await login(t, actor);
    const name = `Private ${randomUUID()}`;
    await session.request('PATCH', '/api/me', { name, locale: 'en' });
    await session.request('PATCH', '/api/me', { name });
    const entries = await audits(actor.userId, 'user.profile_updated');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      targetId: actor.userId,
      workspaceId: null,
      metadata: { fields: ['name', 'locale'] },
    });
    expect(JSON.stringify(entries)).not.toContain(name);
  });

  it('records a workspace switch once, out of sight of both workspaces', async () => {
    const actor = await createUser(t);
    const [first, second] = [await createWorkspaceWith(t, actor), await createWorkspaceWith(t, actor)];
    const session = await login(t, actor);
    const to = (workspaceId: string) => session.request('POST', '/api/me/active-workspace', { workspaceId });
    expect((await to(second)).statusCode).toBe(200);
    expect((await to(second)).statusCode).toBe(200);
    expect((await to('unknown')).statusCode).toBe(404);
    const entries = await audits(actor.userId, 'auth.workspace_switched');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ targetId: second, workspaceId: null, metadata: { from: first } });
    const visible = (await session.request('GET', '/api/workspaces/current/audit')).body;
    expect(visible).not.toContain('auth.workspace_switched');
  });
});
