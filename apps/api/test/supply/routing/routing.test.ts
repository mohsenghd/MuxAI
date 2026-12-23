// Capacity supply behind the public API: which source is used, what is reserved, settled and
// recorded, and what the customer sees.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BillingError, SUPPLY_CONNECTION_PORT, SUPPLY_HEALTH_PORT } from '@muxai/contracts';
import type { SupplyConnectionPort, SupplyHealthPort } from '@muxai/contracts';
import { SYNTHETIC_PROVIDER } from '@muxai/gateway';
import { sseFrames, waitFor } from '../../gateway/harness.ts';
import { agreement, MODEL, startSupply, type Supply } from './harness.ts';

let s: Supply;
beforeAll(async () => {
  s = await startSupply();
});
afterAll(() => s.close());
beforeEach(() => s.reset());

/** The invariant of every path: one settle or release per reservation, and one per customer hold. */
afterEach(() => {
  for (const [id, closings] of s.capacity.closings) expect(closings, id).toHaveLength(1);
  const { authorized, settled, released } = s.h.billing;
  expect(settled.length + released.length).toBe(authorized.length);
});

const chat = (body: Record<string, unknown> = {}) =>
  s.h.chat({ model: MODEL, max_tokens: 40, ...body });
const errorOf = (res: { json: <T>() => T }) =>
  res.json<{ error: { code: string; message: string } }>().error;
const served = async (count: number): Promise<string[]> => {
  const from = s.capacity.reserves.length;
  for (let i = 0; i < count; i += 1) expect((await chat()).statusCode).toBe(200);
  return s.capacity.asked.slice(from);
};
const tally = (ids: string[]) =>
  ids.reduce<Record<string, number>>((sum, id) => ({ ...sum, [id]: (sum[id] ?? 0) + 1 }), {});

describe('serving from capacity', () => {
  it('streams through an account, settles its capacity and charges the customer once', async () => {
    await s.members({ a: {} });
    const res = await chat({ stream: true, stream_options: { include_usage: true } });
    expect(res.statusCode).toBe(200);
    const frames = sseFrames(res.payload);
    expect(frames.at(-1)).toBe('[DONE]');
    const usage = frames
      .slice(0, -1)
      .map((f) => JSON.parse(f) as { usage?: { prompt_tokens: number; completion_tokens: number } })
      .find((f) => f.usage)?.usage;
    expect(usage).toBeDefined();

    expect(s.capacity.reserves).toMatchObject([
      {
        attempt: 0,
        modelId: MODEL,
        workspaceId: 'ws_1',
        requestId: res.headers['x-request-id'],
        estimate: { requests: 1, maxOutputTokens: 40 },
        source: { accountId: 'a', poolId: 'pool_1', agreementId: 'agr_1' },
      },
    ]);
    expect(s.capacity.settles).toMatchObject([
      {
        reachedProvider: true,
        usage: {
          source: 'provider',
          inputTokens: usage?.prompt_tokens,
          outputTokens: usage?.completion_tokens,
        },
      },
    ]);
    expect(s.h.billing.settled).toHaveLength(1);
    expect(s.h.billing.settled[0]).toMatchObject({
      outcome: 'completed',
      attempts: [
        {
          supplyAccountId: 'a',
          costBasis: 'FIXED_CAPACITY',
          costRateId: 'rate_1',
          planningUnitCosts: { input: 1n },
          capacityReservationId: [...s.capacity.closings.keys()][0],
        },
      ],
    });
    expect(await s.attempts(res.headers['x-request-id'])).toMatchObject([
      {
        sequence: 0,
        result: 'success',
        supplyAccountId: 'a',
        poolId: 'pool_1',
        costBasis: 'FIXED_CAPACITY',
        capacityReservationId: [...s.capacity.closings.keys()][0],
        failureClass: null,
      },
    ]);
  });

  it('tells the customer nothing about suppliers, accounts, pools or costs', async () => {
    const id = `acct-${randomUUID()}`;
    await s.members({ [id]: {} });
    const list = await s.h.app.inject({
      url: '/v1/models',
      headers: { authorization: 'Bearer mux_test_key' },
    });
    expect(list.payload).toContain(MODEL);
    const ok = await chat();
    const stream = await chat({ stream: true });
    await s.control.faults({ policyRestriction: true });
    const refused = await chat();
    expect(refused.statusCode).toBeGreaterThanOrEqual(500);
    for (const res of [list, ok, stream, refused]) {
      const seen = `${res.payload} ${JSON.stringify(res.headers)}`;
      for (const secret of [
        id,
        'pool_1',
        'agr_1',
        'sup_1',
        'rate_1',
        'syn_',
        SYNTHETIC_PROVIDER.id,
        s.supplier.url,
        'subscription',
        'restrict',
      ])
        expect(seen, secret).not.toContain(secret);
    }
  });

  it('counts for itself when the supplier reports no usage', async () => {
    await s.members({ a: { supplier: { estimatedOnly: true } } });
    expect((await chat()).statusCode).toBe(200);
    expect(s.capacity.settles).toMatchObject([
      { reachedProvider: true, usage: { source: 'estimated' } },
    ]);
  });
});

describe('order of the sources', () => {
  it('goes round over equal accounts', async () => {
    await s.members({ a: {}, b: {}, c: {} });
    const order = await served(9);
    expect(tally(order)).toEqual({ a: 3, b: 3, c: 3 });
    expect(new Set(order.slice(0, 3)).size).toBe(3);
  });

  it('keeps the weights 50, 30 and 20', async () => {
    await s.members({
      a: { pool: { weight: 50 } },
      b: { pool: { weight: 30 } },
      c: { pool: { weight: 20 } },
    });
    await s.strategy('pool_1', 'WEIGHTED');
    expect(tally(await served(40))).toEqual({ a: 20, b: 12, c: 8 });
  });

  it('uses the preferred member, and the next one only when capacity refuses', async () => {
    await s.members({ a: { pool: { memberPriority: 1 } }, b: { pool: { memberPriority: 2 } } });
    await s.strategy('pool_1', 'PRIORITY');
    expect(await served(2)).toEqual(['a', 'a']);
    s.capacity.refuse.set('a', 'capacity');
    expect(await served(1)).toEqual(['a', 'b']);
    // A refusal is not an attempt.
    expect(s.h.billing.settled.at(-1)?.attempts).toMatchObject([{ supplyAccountId: 'b' }]);
  });
});

describe('refusals before anything is sent', () => {
  const expectShortage = async (stream = false): Promise<void> => {
    const res = await chat({ stream });
    expect(errorOf(res)).toMatchObject({ code: 'no_eligible_route' });
    expect(s.h.billing.settled).toEqual([]);
    expect((await s.control.state()).accounts.every((account) => account.accepted === 0)).toBe(
      true,
    );
  };

  it('refuses without an approved agreement, and serves again after approval', async () => {
    await s.members({ a: {} });
    s.directory.agreements.set('agr_1', agreement({ status: 'PENDING_VERIFICATION' }));
    await expectShortage(true);
    expect(s.capacity.reserves).toEqual([]);
    s.directory.agreements.set('agr_1', agreement());
    expect((await chat()).statusCode).toBe(200);
  });

  it('releases the customer hold when the approval ends between admission and dispatch', async () => {
    await s.members({ a: {} });
    const { agreement: read } = s.directory.port;
    s.directory.port.agreement = async () => agreement({ status: 'SUSPENDED' });
    try {
      await expectShortage();
    } finally {
      s.directory.port.agreement = read!;
    }
    expect(s.h.billing.authorized).toHaveLength(1);
    expect(s.h.billing.released).toHaveLength(1);
    expect(s.capacity.reserves).toEqual([]);
  });

  it.each([
    [
      'the agreement is suspended',
      () => void s.directory.agreements.set('agr_1', agreement({ status: 'SUSPENDED' })),
    ],
    ['the pool is paused', () => void (s.directory.views[0]!.pool.poolStatus = 'PAUSED')],
  ])('dispatches nothing once %s, with every cache warm', async (_name, change) => {
    for (const between of [false, true]) {
      s.directory.views = [];
      await s.members({ a: {} });
      s.directory.agreements.set('agr_1', agreement());
      expect((await chat()).statusCode).toBe(200);
      const accepted = async () => (await s.control.state()).accounts[0]?.accepted;
      const before = await accepted();
      const reserves = s.capacity.reserves.length;
      const { agreement: read } = s.directory.port;
      // Nobody announces the change: it is made before the request, or after its selection, when
      // the check before the attempt begins.
      if (between)
        s.directory.port.agreement = async (id) => {
          change();
          return read!(id);
        };
      else change();
      try {
        expect(errorOf(await chat())).toMatchObject({ code: 'no_eligible_route' });
      } finally {
        s.directory.port.agreement = read!;
      }
      expect(await accepted()).toBe(before);
      expect(s.capacity.reserves).toHaveLength(reserves);
    }
  });

  it('asks once for the rates of all usable accounts, again for every request', async () => {
    await s.members({ a: {}, b: {}, c: { accountState: 'SUSPENDED' } });
    s.cost.asked = [];
    expect((await chat()).statusCode).toBe(200);
    s.cost.costs = null;
    await expect(chat()).resolves.toMatchObject({ statusCode: 503 });
    expect(s.cost.asked.map((ids) => [...ids].sort())).toEqual([
      ['a', 'b'],
      ['a', 'b'],
    ]);
  });

  it('releases the customer hold when every source is full', async () => {
    await s.members({ a: {}, b: {} });
    s.capacity.refuse.set('a', 'capacity').set('b', 'concurrency');
    await expectShortage();
    expect(s.capacity.asked.sort()).toEqual(['a', 'b']);
    expect(s.h.billing.released).toHaveLength(1);
  });

  it.each([
    ['the engine is down', () => (s.capacity.reserveFails = true)],
    ['the reservation was swept', () => (s.capacity.sweeps = true)],
    ['the inventory is down', () => (s.directory.broken = true)],
    ['no cost rate is known', () => (s.cost.costs = null)],
  ])('serves nothing when %s', async (_name, arrange) => {
    await s.members({ a: {} });
    arrange();
    await expectShortage();
  });

  it.each([
    ['account state', { accountState: 'SUSPENDED' as const }],
    ['other type than its provider', { supplyType: 'ENTERPRISE_CAPACITY' as const }],
    ['routing switch', { routingEnabled: false }],
    ['paid term', { termEndsAt: null }],
    ['credential', { hasCredential: false }],
    ['other workspace', { dedicatedWorkspaceId: 'ws_2' }],
    ['pool list', { pool: { authorizedWorkspaceIds: ['ws_2'] } }],
    ['paused pool', { pool: { poolStatus: 'PAUSED' as const } }],
  ])('does not use an account that fails on: %s', async (_name, options) => {
    await s.members({ a: options });
    await expectShortage();
    expect(s.capacity.reserves).toEqual([]);
  });

  it('refuses a customer without credit before it touches capacity', async () => {
    await s.members({ a: {} });
    s.h.billing.refuseWith = new BillingError('INSUFFICIENT_CREDIT', 'no credit');
    expect((await chat()).statusCode).toBe(402);
    expect(s.capacity.reserves).toEqual([]);
  });
});

describe('failures of the supplier', () => {
  it('moves to another account after a server error and charges once', async () => {
    await s.members({ a: { pool: { memberPriority: 1 } }, b: { pool: { memberPriority: 2 } } });
    await s.strategy('pool_1', 'PRIORITY');
    await s.control.faults({ accountId: 'a', serverError: 503 });
    const res = await chat();
    expect(res.statusCode).toBe(200);
    expect(s.h.billing.authorized).toHaveLength(1);
    expect(s.h.billing.settled).toHaveLength(1);
    const attempts = await s.attempts(res.headers['x-request-id']);
    expect(attempts.at(0)).toMatchObject({
      supplyAccountId: 'a',
      result: 'error',
      failureClass: 'TEMPORARY_UPSTREAM',
    });
    expect(attempts.at(-1)).toMatchObject({ supplyAccountId: 'b', result: 'success' });
    expect(s.capacity.settles[0]).toMatchObject({
      reachedProvider: true,
      definitiveError: true,
      usage: null,
    });
  });

  it('stops after a policy restriction, holds the whole scope and opens one incident', async () => {
    await s.members({ a: { quotaGroupIds: ['g1'] }, b: {}, c: {} });
    await s.control.faults({ policyRestriction: true });
    const res = await chat();
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    // The other members have the same agreement: none is asked.
    expect(s.capacity.asked).toHaveLength(1);
    const [first] = s.capacity.asked;
    expect(s.capacity.holds).toContainEqual({
      scope: 'ACCOUNT',
      scopeId: first,
      cause: 'POLICY_RESTRICTION',
    });
    expect(s.capacity.holds).toContainEqual({
      scope: 'AGREEMENT',
      scopeId: 'agr_1',
      cause: 'POLICY_RESTRICTION',
    });
    expect(s.directory.transitions).toMatchObject([{ accountId: first, to: 'SUSPENDED' }]);
    const incidents = await s.h.prisma.supplyIncident.findMany();
    expect(incidents).toMatchObject([
      { accountId: first, code: 'policy_restriction', status: 'OPEN', occurrences: 1 },
    ]);
    expect(s.directory.transitions[0]?.cause.incidentId).toBe(incidents[0]?.id);
    expect(s.h.fakes.events).toMatchObject([{ type: 'supply.incident_opened' }]);
    expect(s.h.billing.released.length + s.h.billing.settled.length).toBe(1);
  });

  it('may use another agreement after a restriction', async () => {
    await s.members({
      a: { pool: { memberPriority: 1 } },
      b: { pool: { memberPriority: 2 } },
      c: { agreementId: 'agr_2', pool: { memberPriority: 3 } },
    });
    await s.strategy('pool_1', 'PRIORITY');
    await s.control.faults({ accountId: 'a', policyRestriction: true });
    expect((await chat()).statusCode).toBe(200);
    expect(s.capacity.asked).toEqual(['a', 'c']);
  });

  it('suspends an account whose key is refused, without trying its neighbours', async () => {
    await s.members({ a: { pool: { memberPriority: 1 } }, b: { pool: { memberPriority: 2 } } });
    await s.strategy('pool_1', 'PRIORITY');
    await s.control.faults({ accountId: 'a', authFailure: true });
    expect((await chat()).statusCode).toBeGreaterThanOrEqual(500);
    expect(s.capacity.asked).toEqual(['a']);
    expect(s.capacity.holds).toEqual([{ scope: 'ACCOUNT', scopeId: 'a', cause: 'AUTHENTICATION' }]);
    expect(s.directory.transitions).toMatchObject([{ accountId: 'a', to: 'SUSPENDED' }]);
    // The next request may use the neighbour: only the failed account is held.
    expect((await chat()).statusCode).toBe(200);
    expect(s.capacity.asked).toEqual(['a', 'b']);
  });

  it('does not try another member of an exhausted group', async () => {
    const window = {
      key: 'shared',
      unit: 'REQUESTS' as const,
      allowance: 1,
      kind: 'FIXED' as const,
      sizeSeconds: 86_400,
    };
    const member = { quotaGroupIds: ['g1'], supplier: { groupId: 'g1' } };
    await s.members(
      {
        a: { ...member, pool: { memberPriority: 1 } },
        b: { ...member, pool: { memberPriority: 2 } },
        c: { pool: { memberPriority: 3 } },
      },
      [{ id: 'g1', windows: [window] }],
    );
    await s.strategy('pool_1', 'PRIORITY');
    expect(await served(1)).toEqual(['a']);
    expect(await served(1)).toEqual(['a', 'c']);
    expect(s.capacity.settles[1]).toMatchObject({
      failure: 'QUOTA_EXHAUSTED',
      quotaSignal: { scope: 'group' },
    });
  });

  it('answers a shortage at every account like missing capacity', async () => {
    await s.members({ a: {}, b: {} });
    await s.control.faults({ rateLimit: { scope: 'account', resetSeconds: 60 } });
    expect(errorOf(await chat())).toMatchObject({ code: 'no_eligible_route' });
    // The supplier was asked, so the hold ends as a failed settlement, which charges nothing.
    expect(s.h.billing.settled).toMatchObject([
      { outcome: 'failed', usage: { inputTokens: 0, outputTokens: 0, requests: 0 } },
    ]);
  });

  it('ends a cut stream with an error and never replays it elsewhere', async () => {
    await s.members({ a: {}, b: {} });
    await s.control.faults({ midStreamCut: { afterTokens: 3 } });
    const res = await chat({ stream: true });
    expect(res.payload).toContain('"error"');
    expect(s.capacity.asked).toHaveLength(1);
    expect(s.capacity.settles).toMatchObject([
      { reachedProvider: true, definitiveError: false, usage: { source: 'estimated' } },
    ]);
    // The limit counts what the customer pays for.
    const [settled] = s.h.billing.settled;
    expect(settled).toMatchObject({ outcome: 'partial', attempts: [{ usage: settled?.usage }] });
    expect(s.capacity.settles[0]?.usage).toEqual(settled?.usage);
  });

  it('settles when the customer leaves in the middle', async () => {
    await s.members({ a: { supplier: { responseTokens: 40 } } });
    await s.control.faults({ chunkDelayMs: 50 });
    await s.h.app.listen({ port: 4111, host: '127.0.0.1' });
    const caller = new AbortController();
    const res = await fetch('http://127.0.0.1:4111/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer mux_test_key', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        max_tokens: 40,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      signal: caller.signal,
    });
    const reader = res.body!.getReader();
    for (let i = 0; i < 3; i += 1) await reader.read();
    caller.abort();
    await waitFor(() => s.h.billing.settled.length === 1 && s.capacity.settles.length === 1);
    expect(s.capacity.settles[0]).toMatchObject({ reachedProvider: true, definitiveError: false });
  });
});

describe('metered supply next to capacity', () => {
  const demo = () => s.h.chat({ model: 'muxai-demo-small' });

  it('leaves provider-level routes as they were', async () => {
    s.directory.broken = true;
    s.capacity.reserveFails = true;
    const res = await demo();
    expect(res.statusCode).toBe(200);
    expect(s.capacity.reserves).toEqual([]);
    expect(await s.attempts(res.headers['x-request-id'])).toMatchObject([
      { supplyAccountId: null, poolId: null, costBasis: 'METERED', capacityReservationId: null },
    ]);
    const [attempt] = s.h.billing.settled[0]!.attempts;
    expect(attempt).not.toHaveProperty('supplyAccountId');
  });

  it('checks an agreement that is attached to a metered provider', async () => {
    await s.h.prisma.gatewayProvider.updateMany({
      where: { kind: 'demo' },
      data: { supplyAgreementId: 'agr_m' },
    });
    try {
      s.directory.agreements.set('agr_m', agreement({ id: 'agr_m', status: 'EXPIRED' }));
      expect(errorOf(await demo())).toMatchObject({ code: 'no_eligible_route' });
      s.directory.agreements.set('agr_m', agreement({ id: 'agr_m' }));
      expect((await demo()).statusCode).toBe(200);
    } finally {
      await s.h.prisma.gatewayProvider.updateMany({
        where: { kind: 'demo' },
        data: { supplyAgreementId: null },
      });
    }
  });
});

describe('connection and health ports', () => {
  it('validates an account and reads its quota without spending any', async () => {
    const window = {
      key: 'day',
      unit: 'REQUESTS' as const,
      allowance: 5,
      kind: 'FIXED' as const,
      sizeSeconds: 86_400,
    };
    await s.members({ a: { supplier: { windows: [window] } } });
    const port = s.h.app.get<SupplyConnectionPort>(SUPPLY_CONNECTION_PORT);
    expect(await port.validate('a')).toMatchObject({ ok: true });
    expect(await port.fetchQuota('a')).toMatchObject({
      supported: true,
      value: { windows: [{ key: 'day', allowance: 5n, consumed: 0n, shared: false }] },
    });
    await s.control.faults({ accountId: 'a', authFailure: true });
    expect(await port.validate('a')).toMatchObject({ ok: false, failureClass: 'AUTHENTICATION' });
    await expect(port.validate('unknown')).rejects.toThrow('not found');
  });

  it('keeps one open incident per account and code', async () => {
    const port = s.h.app.get<SupplyHealthPort>(SUPPLY_HEALTH_PORT);
    const incident = {
      accountId: 'a',
      agreementId: null,
      providerId: null,
      failureClass: 'AUTHENTICATION' as const,
      code: 'authentication_failed',
      detail: 'x'.repeat(2_000),
    };
    const ids = await Promise.all([port.openIncident(incident), port.openIncident(incident)]);
    expect(new Set(ids).size).toBe(1);
    expect(await port.openIncident({ ...incident, code: 'other' })).not.toBe(ids[0]);
    const row = await s.h.prisma.supplyIncident.findUniqueOrThrow({ where: { id: ids[0]! } });
    expect(row).toMatchObject({ occurrences: 2, status: 'OPEN' });
    expect(row.detail).toHaveLength(500);
  });

  it('refuses to move a provider while supply credentials exist for its address', async () => {
    s.directory.usage = { accounts: 1, credentials: 1 };
    const move = () =>
      s.h.app.inject({
        method: 'PATCH',
        url: `/api/admin/providers/${SYNTHETIC_PROVIDER.id}`,
        headers: { cookie: 'session=operator' },
        payload: { baseUrl: 'http://127.0.0.1:4119' },
      });
    const refused = await move();
    expect(refused.statusCode).toBe(409);
    expect(errorOf(refused)).toMatchObject({ code: 'PROVIDER_IN_USE_BY_SUPPLY' });
    const row = await s.h.prisma.gatewayProvider.findUniqueOrThrow({
      where: { id: SYNTHETIC_PROVIDER.id },
    });
    expect(row.baseUrl).toBe(s.supplier.url);
    s.directory.broken = true;
    expect(errorOf(await move())).toMatchObject({ code: 'SUPPLY_USAGE_UNKNOWN' });
    // Without any key at the old address the provider may move.
    Object.assign(s.directory, { broken: false, usage: { accounts: 1, credentials: 0 } });
    expect((await move()).statusCode).toBe(200);
    await s.h.prisma.gatewayProvider.update({
      where: { id: SYNTHETIC_PROVIDER.id },
      data: { baseUrl: s.supplier.url, enabled: true },
    });
  });
});
