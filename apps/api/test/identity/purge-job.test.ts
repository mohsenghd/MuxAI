// The purge job, run by the real pg-boss registry in a worker process role.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { JOB_REGISTRY, type JobRegistry } from '@muxai/contracts';
import { IdentityPurgeJob, PURGE_JOB } from '../../src/domains/identity/jobs/purge.job.ts';
import { createUser, createWorkspaceWith, startTestApp, uniqueEmail, type TestApp } from './helpers.ts';

const DAY = 24 * 3_600_000;

describe('identity purge job', () => {
  let t: TestApp;
  let worker: TestApp;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(async () => {
    await worker?.app.close();
    await t.app.close();
  });

  it('removes only what is past its retention, when the worker gets the job, and is idempotent', async () => {
    const { userId } = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, { userId, email: '', password: '' });
    const now = Date.now();
    const at = (days: number) => new Date(now + days * DAY);
    const session = (tokenHash: string, times: { idle: number; absolute: number; revoked?: number }) => ({
      userId,
      tokenHash: `${userId}-${tokenHash}`,
      csrfSecret: 'x',
      createdAt: at(-60),
      lastSeenAt: at(-60),
      idleExpiresAt: at(times.idle),
      absoluteExpiresAt: at(times.absolute),
      revokedAt: times.revoked === undefined ? null : at(times.revoked),
    });
    await t.db.session.createMany({
      data: [
        session('live', { idle: 1, absolute: 10 }),
        session('expired-recently', { idle: -5, absolute: 10 }),
        session('revoked-recently', { idle: 1, absolute: 10, revoked: -5 }),
        session('idle-long-ago', { idle: -31, absolute: 10 }),
        session('absolute-long-ago', { idle: 1, absolute: -31 }),
        session('revoked-long-ago', { idle: 1, absolute: 10, revoked: -31 }),
      ],
    });
    const token = (tokenHash: string, expires: number, used?: number) => ({
      userId,
      tokenHash: `${userId}-${tokenHash}`,
      expiresAt: at(expires),
      usedAt: used === undefined ? null : at(used),
    });
    await t.db.passwordResetToken.createMany({
      data: [token('open', 1), token('used-now', 1, -1), token('expired', -8), token('used', 1, -8)],
    });
    const invitation = (label: string, expires: number, revoked?: number) => ({
      workspaceId,
      email: uniqueEmail(label),
      tokenHash: `${userId}-${label}`,
      expiresAt: at(expires),
      revokedAt: revoked === undefined ? null : at(revoked),
    });
    await t.db.invitation.createMany({
      data: [invitation('open', 1), invitation('expired-now', -1), invitation('expired', -8), invitation('revoked', 1, -8)],
    });
    const mail = (link: string, days: number) => ({
      kind: 'INVITATION' as const,
      recipient: userId,
      link,
      createdAt: at(days),
    });
    await t.db.devMail.createMany({ data: [mail('new', -6), mail('old', -8)] });
    await t.db.auditLogEntry.create({
      data: { actorType: 'USER', actorId: userId, action: 'x', targetType: 'y', occurredAt: at(-4000) },
    });

    worker = await startTestApp({ role: 'worker' });
    // The hourly schedule gives one run per slot, which an earlier test run may have used up.
    await t.app.get<JobRegistry>(JOB_REGISTRY).enqueue(PURGE_JOB, { workspaceId: null, payload: {} });
    await vi.waitFor(async () => expect(await t.db.devMail.count({ where: { recipient: userId } })).toBe(1), {
      timeout: 20_000,
      interval: 100,
    });
    // The mailbox is the last step but one; run once more here to be sure that everything is done.
    await worker.app.get(IdentityPurgeJob).run();

    const suffix = (rows: { tokenHash: string }[]) => rows.map((r) => r.tokenHash.replace(`${userId}-`, '')).sort();
    expect(suffix(await t.db.session.findMany({ where: { userId } }))).toEqual([
      'expired-recently',
      'live',
      'revoked-recently',
    ]);
    expect(suffix(await t.db.passwordResetToken.findMany({ where: { userId } }))).toEqual(['open', 'used-now']);
    const invitations = await t.db.invitation.findMany({ where: { workspaceId } });
    expect(invitations).toHaveLength(4);
    expect(suffix(invitations.filter((i) => !i.tokenHash.startsWith('purged:')))).toEqual(['expired-now', 'open']);
    expect(await t.db.auditLogEntry.count({ where: { actorId: userId, action: 'x' } })).toBe(1);

    const again = await worker.app.get(IdentityPurgeJob).run();
    expect(again).toMatchObject({ sessions: 0, resetTokens: 0, invitationTokens: 0, devMails: 0 });
  });
});
