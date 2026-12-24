// Provider warnings for operators: from the gateway's real watch job, over the event bus, to
// GET /api/notifications. Also the isolation of rows that have no workspace.
//
// A running worker checks every provider on its own schedule and writes to every active operator, so
// it would add rows and failed checks in the middle of any test here. Only the test about the worker
// starts one; the others call the watch job themselves in a second app that has no schedule.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EVENT_BUS,
  NOTIFICATION_PORT,
  JOB_REGISTRY,
  type DomainEvent,
  type JobRegistry,
  type NotificationDto,
  type NotificationPort,
  type ProviderDto,
} from '@muxai/contracts';
import { startMockUpstream, type MockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
import type { InProcessEventBus } from '../../src/common/events/in-process-event-bus.ts';
import { GatewayJobsService } from '../../src/domains/gateway/jobs/gateway-jobs.service.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type Actor,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

const LIST = '/api/notifications';

describe('platform notifications', () => {
  let api: TestApp;
  let watcher: TestApp;
  let upstream: MockUpstream;
  let operator: Actor;
  let session: SessionClient;

  const bus = (t: TestApp) => t.app.get<InProcessEventBus>(EVENT_BUS);
  const watch = async () => {
    await watcher.app.get(GatewayJobsService, { strict: false }).watchProviders();
    await bus(watcher).drain();
  };
  const list = async (s: SessionClient, query = '?limit=100') => {
    const res = await s.request('GET', `${LIST}${query}`);
    expect(res.statusCode).toBe(200);
    return res.json<{ data: NotificationDto[]; nextCursor: string | null }>();
  };
  const about = async (s: SessionClient, providerName: string) =>
    (await list(s)).data.filter((n) => n.params.providerName === providerName).map((n) => n.kind);
  const admin = async (method: 'POST' | 'PATCH', path: string, payload: object) => {
    const res = await session.request(method, `/api/admin/providers${path}`, payload);
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json<{ data: ProviderDto }>().data;
  };
  const createProvider = (extra: object = {}) =>
    admin('POST', '', {
      kind: 'openai_compatible',
      name: `watched ${randomUUID()}`,
      baseUrl: upstream.baseUrl,
      options: { requiresApiKey: false },
      ...extra,
    });
  const platformRow = (userId: string, kind = 'provider.low_balance') =>
    api.db.notification.create({ data: { workspaceId: null, userId, kind, params: { providerName: 'direct' } } });

  beforeAll(async () => {
    api = await startTestApp();
    watcher = await startTestApp();
    upstream = await startMockUpstream(4105);
    operator = await createUser(api, { isPlatformOperator: true });
    session = await login(api, operator);
  });
  afterAll(async () => {
    await watcher?.app.close();
    await api?.app.close();
    await upstream?.close();
  });

  it('reports each low-balance episode once, however often the watch job repeats it', async () => {
    const { id, name } = await createProvider({ lowBalanceThreshold: '5' });
    await watch();
    expect(await about(session, name)).toEqual([]);

    await admin('POST', `/${id}/confirmed-balances`, { amount: '1' });
    await watch();
    await watch();
    await bus(api).drain();
    expect(await about(session, name)).toEqual(['provider.low_balance']);

    await admin('POST', `/${id}/confirmed-balances`, { amount: '50' });
    await watch();
    await admin('POST', `/${id}/confirmed-balances`, { amount: '2' });
    await watch();
    await bus(api).drain();
    expect(await about(session, name)).toEqual(['provider.low_balance', 'provider.low_balance']);
    await admin('POST', `/${id}/confirmed-balances`, { amount: '50' }); // nothing left to announce
  });

  it('reports a low balance found by the job in the worker process', async () => {
    const { id, name } = await createProvider({ lowBalanceThreshold: '5' });
    // The credit was used up since the last look: only the watch job can notice.
    await admin('POST', `/${id}/confirmed-balances`, { amount: '10' });
    await api.db.gatewayProvider.update({ where: { id }, data: { lowBalanceThreshold: 20_000_000_000n } });
    expect(await about(session, name)).toEqual([]);
    const worker = await startTestApp({ role: 'worker' });
    try {
      const job = { workspaceId: null, payload: {} };
      await api.app.get<JobRegistry>(JOB_REGISTRY).enqueue('gateway.provider-health', job);
      await expect.poll(() => about(session, name), { timeout: 15_000 }).toEqual(['provider.low_balance']);
    } finally {
      await worker.app.close();
      await admin('POST', `/${id}/confirmed-balances`, { amount: '50' });
    }
    expect(await about(session, name)).toEqual(['provider.low_balance']);
  });

  it('reports a provider that stops answering and its recovery, with and without a workspace', async () => {
    const member = await createUser(api, { isPlatformOperator: true });
    await createWorkspaceWith(api, member);
    const withWorkspace = await login(api, member);
    const suspended = await createUser(api, { isPlatformOperator: true });
    await api.db.user.update({ where: { id: suspended.userId }, data: { status: 'SUSPENDED' } });
    const customer = await createUser(api);
    await createWorkspaceWith(api, customer);

    const { id, name } = await createProvider();
    await admin('PATCH', `/${id}`, { enabled: true });
    try {
      await watch();
      expect(await about(session, name)).toEqual([]);
      await watch(); // unhealthy from the second failure
      expect(await about(session, name)).toEqual(['provider.unhealthy']);
      upstream.enqueue({ json: { object: 'list', data: [] } });
      expect((await session.request('POST', `/api/admin/providers/${id}/check`)).statusCode).toBeLessThan(300);
      await bus(api).drain();
    } finally {
      await admin('PATCH', `/${id}`, { enabled: false });
    }
    for (const s of [session, withWorkspace]) {
      expect(await about(s, name)).toEqual(['provider.recovered', 'provider.unhealthy']);
    }
    const others = { userId: { in: [suspended.userId, customer.userId] }, workspaceId: null };
    expect(await api.db.notification.count({ where: others })).toBe(0);
  });

  it('writes one row per operator for a repeated event in two processes, and a new one per episode', async () => {
    const second = await createUser(api, { isPlatformOperator: true });
    const event = (occurredAt: string): DomainEvent => ({
      type: 'provider.low_balance',
      providerId: 'p-repeat',
      providerName: name,
      occurredAt,
    });
    const name = `repeat ${randomUUID()}`;
    const first = new Date().toISOString();
    const rows = async () => {
      await Promise.all([bus(api).drain(), bus(watcher).drain()]);
      const all = await api.db.notification.findMany({ where: { params: { path: ['providerName'], equals: name } } });
      return [operator, second].map((o) => all.filter((r) => r.userId === o.userId).length);
    };
    for (let i = 0; i < 25; i += 1) for (const t of [api, watcher]) bus(t).publish(event(first));
    expect(await rows()).toEqual([1, 1]);

    // A restarted process has no memory of what it announced.
    const restarted = await startTestApp();
    try {
      bus(restarted).publish(event(first));
      await bus(restarted).drain();
    } finally {
      await restarted.app.close();
    }
    expect(await rows()).toEqual([1, 1]);

    for (const t of [api, watcher]) bus(t).publish(event(new Date(Date.parse(first) + 1).toISOString()));
    expect(await rows()).toEqual([2, 2]);
  });

  it('announces a margin breach and a margin warning once per event, however often it is delivered', async () => {
    const { userId } = await createUser(api, { isPlatformOperator: true });
    const customer = await createUser(api);
    const accountId = `account-${randomUUID()}`;
    const start = Date.now();
    const send = async (costRateId: string, severity?: 'BREACH' | 'WARNING', modelId = 'model-a', at = 0) => {
      const occurredAt = new Date(start + at).toISOString();
      for (const t of [api, watcher, api])
        bus(t).publish({
          type: 'supply.margin_breach',
          accountId,
          modelId,
          costRateId,
          ...(severity ? { severity } : {}),
          occurredAt,
        });
      await Promise.all([bus(api).drain(), bus(watcher).drain()]);
    };
    const kinds = async (id = userId) =>
      (
        await api.db.notification.findMany({
          where: { userId: id, params: { path: ['accountName'], equals: accountId } },
          orderBy: { createdAt: 'asc' },
        })
      ).map((row) => `${row.kind}:${(row.params as { modelId: string }).modelId}`);
    await send('rate-1', 'WARNING');
    expect(await kinds()).toEqual(['supply.margin_warning:model-a']);
    await send('rate-1');
    await send('rate-1', 'BREACH'); // the same as absent
    await send('rate-1', undefined, 'model-b');
    await send('rate-2');
    expect((await kinds()).sort()).toEqual([
      'supply.margin_breach:model-a',
      'supply.margin_breach:model-a',
      'supply.margin_breach:model-b',
      'supply.margin_warning:model-a',
    ]);
    // A price change breaks the margin of the same rate again; then the event is delivered again.
    for (let n = 0; n < 2; n += 1) await send('rate-1', 'BREACH', 'model-b', 60_000);
    expect((await kinds()).filter((kind) => kind === 'supply.margin_breach:model-b')).toHaveLength(2);
    expect(await kinds(customer.userId)).toEqual([]);
  });

  it('tells operators once per term and outcome what became of the cost rates of an account', async () => {
    const { userId } = await createUser(api, { isPlatformOperator: true });
    const customer = await createUser(api);
    const accountId = `account-${randomUUID()}`;
    const send = async (termId: string, outcome: 'REPUBLISHED' | 'STATED_KEPT' | 'NO_RATE') => {
      // A replay may carry another time.
      for (const t of [api, watcher, api])
        bus(t).publish({
          type: 'supply.rates_after_term',
          accountId,
          termId,
          outcome,
          occurredAt: new Date(Date.now() + Math.floor(Math.random() * 1e6)).toISOString(),
        });
      await Promise.all([bus(api).drain(), bus(watcher).drain()]);
    };
    await send('term-1', 'REPUBLISHED');
    await send('term-1', 'STATED_KEPT');
    await send('term-1', 'NO_RATE');
    await send('term-2', 'REPUBLISHED');
    const rows = await api.db.notification.findMany({ where: { userId, kind: { startsWith: 'supply.' } } });
    expect(rows.map((row) => row.kind).sort()).toEqual([
      'supply.no_rate_after_term',
      'supply.rates_republished',
      'supply.rates_republished',
      'supply.stated_rate_kept',
    ]);
    for (const row of rows) expect(row).toMatchObject({ workspaceId: null, params: { accountName: accountId } });
    expect(await api.db.notification.count({ where: { userId: customer.userId } })).toBe(0);
  });

  it('tells operators about a usage difference and a low balance of a seller, each once', async () => {
    const { userId } = await createUser(api, { isPlatformOperator: true });
    const accountId = `account-${randomUUID()}`;
    const [first, later] = ['2031-05-03T00:00:00.000Z', '2031-05-09T00:00:00.000Z'] as const;
    const send = async (event: DomainEvent) => {
      for (const t of [api, watcher, api]) bus(t).publish(event);
      await Promise.all([bus(api).drain(), bus(watcher).drain()]);
    };
    const difference = (reconciliationId: string, adopted: boolean) =>
      send({
        type: 'supply.usage_difference',
        accountId,
        definitionId: 'definition',
        reconciliationId,
        adopted,
        occurredAt: first,
      });
    const low = (currency: string, occurredAt: string) =>
      send({ type: 'supply.balance_low', accountId, currency, occurredAt });
    await difference(`${accountId}-1`, true);
    await difference(`${accountId}-2`, false);
    await low('CNY', first);
    await low('USD', first);
    await low('CNY', later);
    const rows = await api.db.notification.findMany({ where: { userId, kind: { startsWith: 'supply.' } } });
    expect(rows).toHaveLength(5);
    expect(rows.map(({ kind, params }) => [kind, params])).toEqual(
      expect.arrayContaining([
        ['supply.usage_difference', { accountName: accountId, adopted: true }],
        ['supply.usage_difference', { accountName: accountId, adopted: false }],
        ['supply.balance_low', { accountName: accountId, currency: 'CNY' }],
        ['supply.balance_low', { accountName: accountId, currency: 'USD' }],
      ]),
    );
    // A second episode is a second row; a replay is not.
    expect(rows.filter(({ dedupeKey }) => dedupeKey?.includes(':CNY:'))).toHaveLength(2);
  });

  it('announces an exchange rate once per expiry, before and after it', async () => {
    const start = Date.now() + Math.floor(Math.random() * 1e12);
    const [day, next] = [start, start + 86_400_000].map((ms) => new Date(ms).toISOString()) as [string, string];
    const send = async (expiresAt: string | null, expired: boolean) => {
      for (const t of [api, watcher])
        bus(t).publish({
          type: 'billing.exchange_rate_expiring',
          expiresAt,
          expired,
          occurredAt: new Date().toISOString(),
        });
      await Promise.all([bus(api).drain(), bus(watcher).drain()]);
    };
    const customer = await createUser(api);
    // A worker of another test may have announced the real rate to the shared operator.
    const { userId: fresh } = await createUser(api, { isPlatformOperator: true });
    const seen = async (userId = fresh) =>
      (
        await api.db.notification.findMany({
          where: { userId, kind: { startsWith: 'billing.exchange_rate_' } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      ).map((row) => [row.kind.slice('billing.exchange_rate_'.length), row.params]);
    for (let i = 0; i < 3; i += 1) await send(day, false);
    expect(await seen()).toEqual([['expiring', { expiresAt: day }]]);
    for (let i = 0; i < 3; i += 1) await send(day, true);
    await send(next, false);
    await send(null, true);
    await send(null, true);
    const all = await seen();
    expect(all).toHaveLength(4);
    expect(all).toEqual(
      expect.arrayContaining([
        ['expired', { expiresAt: day }],
        ['expiring', { expiresAt: next }],
        ['expired', {}],
      ]),
    );
    expect(await seen(customer.userId)).toEqual([]);
  });

  it('announces waiting holds once per operator, side and UTC day', async () => {
    const operators = [
      await createUser(api, { isPlatformOperator: true }),
      await createUser(api, { isPlatformOperator: true }),
    ];
    const suspended = await createUser(api, { isPlatformOperator: true });
    await api.db.user.update({ where: { id: suspended.userId }, data: { status: 'SUSPENDED' } });
    const customer = await createUser(api);
    const oldestSince = '2031-05-01T08:00:00.000Z';
    const send = async (side: 'customer' | 'capacity', occurredAt: string, count: number) => {
      for (const t of [api, watcher])
        bus(t).publish({ type: 'holds.waiting_for_operator', side, count, oldestSince, occurredAt });
      await Promise.all([bus(api).drain(), bus(watcher).drain()]);
    };
    const seen = async ({ userId }: Actor) =>
      (
        await api.db.notification.findMany({
          where: { userId, params: { path: ['oldestSince'], equals: oldestSince } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      ).map((row) => [row.kind, row.params, row.workspaceId]);
    const row = (side: string, count: number) => [`holds.${side}_waiting`, { count, oldestSince }, null];

    await send('customer', '2031-05-03T00:00:00.000Z', 3);
    await send('customer', '2031-05-03T23:59:59.999Z', 4);
    for (const actor of operators) expect(await seen(actor)).toEqual([row('customer', 3)]);
    await send('capacity', '2031-05-03T12:00:00.000Z', 1);
    await send('customer', '2031-05-04T00:00:00.000Z', 5);
    for (const actor of operators) {
      const rows = await seen(actor);
      expect(rows).toHaveLength(3);
      expect(rows).toEqual(expect.arrayContaining([row('customer', 3), row('capacity', 1), row('customer', 5)]));
    }
    for (const actor of [suspended, customer]) expect(await seen(actor)).toEqual([]);
  });

  it('serves every notification route to an operator without an active workspace', async () => {
    const alone = await createUser(api, { isPlatformOperator: true });
    const s = await login(api, alone);
    expect(s.me.activeWorkspaceId).toBeNull();
    const first = await platformRow(alone.userId, 'provider.unhealthy');
    await platformRow(alone.userId, 'provider.recovered');
    expect((await list(s)).data).toHaveLength(2);
    expect((await s.request('GET', `${LIST}/unread-count`)).json().data).toEqual({ count: 2 });
    const read = await s.request('POST', `${LIST}/${first.id}/read`);
    expect(read.statusCode).toBe(200);
    expect(read.json().data).toMatchObject({
      kind: 'provider.unhealthy',
      params: { providerName: 'direct' },
      readAt: expect.any(String),
    });
    expect((await list(s, '?unread=true')).data.map((n) => n.kind)).toEqual(['provider.recovered']);
    expect((await s.request('POST', `${LIST}/read-all`)).json().data).toEqual({ updated: 1 });
    expect((await s.request('GET', `${LIST}/unread-count`)).json().data).toEqual({ count: 0 });
  });

  it('never shows an operator the rows of another workspace, of a colleague or of another operator', async () => {
    const both = await createUser(api, { isPlatformOperator: true });
    const a = await createWorkspaceWith(api, both);
    const b = await createWorkspaceWith(api, both);
    const other = await createUser(api, { isPlatformOperator: true });
    const notify = (workspaceId: string, kind: string) =>
      api.app.get<NotificationPort>(NOTIFICATION_PORT).notify({ workspaceId, userId: both.userId, kind });
    await notify(a, 'in-a');
    await notify(b, 'in-b');
    await platformRow(both.userId, 'mine');
    const foreign = await platformRow(other.userId, 'theirs');
    const inB = await api.db.notification.findFirstOrThrow({ where: { workspaceId: b, userId: both.userId } });

    const s = await login(api, both);
    expect((await s.request('POST', '/api/me/active-workspace', { workspaceId: a })).statusCode).toBe(200);
    const kinds = async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      // One per page: the cursor carries an OR of its own, which must not replace the scope.
      do {
        const page = await list(s, `?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        seen.push(...page.data.map((n) => n.kind));
        cursor = page.nextCursor;
      } while (cursor);
      return seen.sort();
    };
    expect(await kinds()).toEqual(['in-a', 'mine']);
    expect((await s.request('GET', `${LIST}/unread-count`)).json().data).toEqual({ count: 2 });
    for (const id of [inB.id, foreign.id]) {
      expect((await s.request('POST', `${LIST}/${id}/read`)).statusCode).toBe(404);
    }
    expect((await s.request('POST', `${LIST}/read-all`)).json().data).toEqual({ updated: 2 });
    const untouched = await api.db.notification.count({ where: { id: { in: [inB.id, foreign.id] }, readAt: null } });
    expect(untouched).toBe(2);
  });

  it('never shows a platform row to somebody who is not, or no longer, an operator', async () => {
    const customer = await createUser(api);
    await createWorkspaceWith(api, customer);
    const former = await createUser(api, { isPlatformOperator: true });
    const formerSession = await login(api, former);
    const rows = [await platformRow(customer.userId), await platformRow(former.userId)];
    expect((await list(formerSession)).data).toHaveLength(1);
    await api.db.user.update({ where: { id: former.userId }, data: { isPlatformOperator: false } });

    const customerSession = await login(api, customer);
    expect((await list(customerSession)).data).toEqual([]);
    expect((await customerSession.request('GET', `${LIST}/unread-count`)).json().data).toEqual({ count: 0 });
    expect((await customerSession.request('POST', `${LIST}/read-all`)).json().data).toEqual({ updated: 0 });
    expect((await customerSession.request('POST', `${LIST}/${rows[0]?.id}/read`)).statusCode).toBe(404);

    // Without a workspace there is nothing left to show: the answer other workspace routes give.
    for (const [method, url] of [
      ['GET', LIST],
      ['GET', `${LIST}/unread-count`],
      ['POST', `${LIST}/read-all`],
      ['POST', `${LIST}/${rows[1]?.id}/read`],
    ] as const) {
      const res = await formerSession.request(method, url);
      expect([res.statusCode, res.json().error.code], url).toEqual([403, 'NO_ACTIVE_WORKSPACE']);
    }
    const ids = rows.map((r) => r.id);
    expect(await api.db.notification.count({ where: { id: { in: ids }, readAt: null } })).toBe(2);
  });

  it('applies a withdrawn or returned operator role to the very next request of an open session', async () => {
    const user = await createUser(api, { isPlatformOperator: true });
    await platformRow(user.userId);
    const s = await login(api, user);
    for (let i = 0; i < 20; i += 1) {
      const isPlatformOperator = i % 2 === 1;
      expect((await s.request('GET', LIST)).statusCode).toBe(isPlatformOperator ? 403 : 200);
      await api.db.user.update({ where: { id: user.userId }, data: { isPlatformOperator } });
      expect((await s.request('GET', LIST)).statusCode).toBe(isPlatformOperator ? 200 : 403);
    }
  });
});
