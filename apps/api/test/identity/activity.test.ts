// Active workspaces and users. The clock is moved into a period of its own, so other tests that
// share the database do not add to the figures.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformActivityDto } from '@muxai/contracts';
import { ActivityService, SLOT_MS } from '../../src/domains/identity/activity/activity.service.ts';
import { IdentityPurgeJob } from '../../src/domains/identity/jobs/purge.job.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type Actor,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('platform activity', () => {
  let t: TestApp;
  let activity: ActivityService;
  let operatorActor: Actor;
  /** Start of an empty day of this test, far in the future. */
  let day: number;

  beforeAll(async () => {
    t = await startTestApp();
    activity = t.app.get(ActivityService);
    operatorActor = await createUser(t, { isPlatformOperator: true });
    await t.db.activitySlot.deleteMany({ where: { slot: { gt: new Date(Date.now() + 100 * DAY) } } });
    day = (Math.floor(Date.now() / DAY) + 200) * DAY;
  });
  afterAll(async () => {
    await t.app.close();
  });
  beforeEach(() => {
    day += 10 * DAY;
  });

  const at = (time: number) => {
    t.clock.reset();
    t.clock.advance(time - Date.now());
  };
  const report = async (from: number, to: number) => {
    await activity.flush();
    const query = new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    // Asked outside the measured period: the operator's own request must not count in it.
    at(day - 5 * DAY);
    const operator = await login(t, operatorActor);
    const res = await operator.request('GET', `/api/admin/activity?${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: PlatformActivityDto }>().data;
  };
  const get = async (session: SessionClient) =>
    expect((await session.request('GET', '/api/workspaces/current')).statusCode).toBe(200);

  it('counts distinct users and workspaces that made a request in the range', async () => {
    at(day + 9 * HOUR + 60_000);
    const owner = await createUser(t);
    const first = await createWorkspaceWith(t, owner);
    await createWorkspaceWith(t, await createUser(t)); // nobody signs in
    const member = await login(t, await addMember(t, first));
    const admin = await login(t, owner);
    for (const session of [admin, admin, member]) await get(session);
    at(day + 20 * HOUR + 60_000);
    await get(await login(t, owner)); // again, in another slot

    expect(await report(day, day + DAY)).toMatchObject({
      from: new Date(day).toISOString(),
      to: new Date(day + DAY).toISOString(),
      activeWorkspaces: 1,
      activeUsers: 2,
    });
    expect(await report(day + 20 * HOUR, day + DAY)).toMatchObject({ activeWorkspaces: 1, activeUsers: 1 });
    // The end is exclusive, the start inclusive, at half-hour boundaries.
    const slot = day + 9 * HOUR;
    expect(await report(day, slot)).toMatchObject({ activeWorkspaces: 0, activeUsers: 0 });
    expect(await report(slot + SLOT_MS, day + 20 * HOUR)).toMatchObject({ activeWorkspaces: 0, activeUsers: 0 });
    expect(await report(slot, slot + SLOT_MS)).toMatchObject({ activeWorkspaces: 1, activeUsers: 2 });
    // Nothing but slot, kind and ID is kept.
    const row = await t.db.activitySlot.findFirstOrThrow({ where: { subjectId: owner.userId } });
    expect(Object.keys(row).sort()).toEqual(['slot', 'subject', 'subjectId']);
  });

  it('counts API key requests for the workspace and the owner of the key, not refused ones', async () => {
    at(day - DAY);
    const owner = await createUser(t);
    const ws = await createWorkspaceWith(t, owner);
    const member = await addMember(t, ws);
    const admin = await login(t, owner);
    const create = async (body: object) => {
      const res = await admin.request('POST', '/api/workspaces/current/api-keys', { name: 'k', ...body });
      return res.json<{ data: { secret: string } }>().data.secret;
    };
    const service = await create({});
    const owned = await create({ ownerUserId: member.userId });
    await activity.flush();
    const models = (key: string) => t.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${key}` } });

    at(day + HOUR);
    const forged = `${service.slice(0, -5)}${service.slice(-5) === 'AAAAA' ? 'BBBBB' : 'AAAAA'}`;
    expect((await models(forged)).statusCode).toBe(401);
    expect((await t.app.inject({ url: '/api/me' })).statusCode).toBe(401);
    expect(await report(day, day + DAY)).toMatchObject({ activeWorkspaces: 0, activeUsers: 0 });
    at(day + HOUR);
    expect((await models(service)).statusCode).toBe(200);
    expect(await report(day, day + DAY)).toMatchObject({ activeWorkspaces: 1, activeUsers: 0 });
    at(day + HOUR);
    expect((await models(owned)).statusCode).toBe(200);
    expect(await report(day, day + DAY)).toMatchObject({ activeWorkspaces: 1, activeUsers: 1 });
  });

  it('counts a user without a workspace as a user only', async () => {
    at(day);
    const session = await login(t, await createUser(t));
    expect((await session.request('GET', '/api/me')).statusCode).toBe(200);
    expect(await report(day, day + DAY)).toMatchObject({ activeWorkspaces: 0, activeUsers: 1 });
  });

  it('is for operators, checks the range and says since when it knows', async () => {
    t.clock.reset();
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    expect((await (await login(t, actor)).request('GET', '/api/admin/activity')).statusCode).toBe(403);
    const operator = await login(t, operatorActor);
    for (const query of ['from=yesterday', 'from=2026-02-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z']) {
      expect((await operator.request('GET', `/api/admin/activity?${query}`)).statusCode, query).toBe(400);
    }
    await activity.flush();
    const { data } = (await operator.request('GET', '/api/admin/activity')).json<{ data: PlatformActivityDto }>();
    expect(Date.parse(data.to) - Date.parse(data.from)).toBe(30 * DAY);
    expect(data.activeUsers).toBeGreaterThanOrEqual(2);
    expect(Date.parse(data.recordedSince ?? '')).toBeLessThanOrEqual(Date.now());
  });

  it('forgets records after two years', async () => {
    t.clock.reset();
    const old = { slot: new Date(Date.now() - 732 * DAY), subject: 'USER' as const, subjectId: 'purge-old' };
    const kept = { ...old, slot: new Date(Date.now() - 730 * DAY), subjectId: 'purge-kept' };
    await t.db.activitySlot.createMany({ data: [old, kept], skipDuplicates: true });
    await t.app.get(IdentityPurgeJob).run();
    const left = await t.db.activitySlot.findMany({ where: { subjectId: { startsWith: 'purge-' } } });
    expect(left.map((r) => r.subjectId)).toEqual(['purge-kept']);
    await t.db.activitySlot.deleteMany({ where: { subjectId: 'purge-kept' } });
  });

  // Last: the pause it causes is measured on the clock it moves into the future.
  it('writes once per slot, and neither a failing nor a hanging write touches the request', async () => {
    at(day);
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    const create = vi.spyOn(t.db.activitySlot, 'createMany');
    try {
      create.mockRejectedValueOnce(new Error('database away'));
      await get(session);
      await activity.flush();
      await get(session); // paused: no further statement
      expect(create).toHaveBeenCalledTimes(1);
      at(day + 61_000);
      await Promise.all([get(session), get(session), get(session)]);
      await activity.flush();
      expect(create).toHaveBeenCalledTimes(2);

      let finish = (): void => undefined;
      const hanging = new Promise((resolve) => (finish = () => resolve({ count: 0 })));
      create.mockReturnValueOnce(hanging as never);
      at(day + HOUR);
      await get(session); // answered although the write never ends
      expect(create).toHaveBeenCalledTimes(3);
      finish();
    } finally {
      create.mockRestore();
    }
    expect(t.logs()).toContain('activity was not recorded');
    expect(await report(day, day + SLOT_MS)).toMatchObject({ activeWorkspaces: 1, activeUsers: 1 });
  });
});
