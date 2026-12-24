// What operators see and do: decisions, simulator, preview, incidents, health, and the free checks.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { emptyUsage, SUPPLY_CONNECTION_PORT, SUPPLY_RELIABILITY_PORT } from '@muxai/contracts';
import type {
  GatewayHealthDto,
  RoutingDecisionDto,
  RoutingDistributionDto,
  RoutingPlanDto,
  RoutingPolicyDto,
  RoutingPreviewDto,
  SupplyConnectionPort,
  SupplyIncidentDto,
  SupplyReliabilityPort,
  SupplySourceHealthDto,
} from '@muxai/contracts';
import type { GatewayAttemptResult } from '@muxai/database';
import { SYNTHETIC_PROVIDER } from '@muxai/gateway';
import { GatewayJobsService } from '../../../src/domains/gateway/jobs/gateway-jobs.service.ts';
import { InterruptedRequestsJob } from '../../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { RequestLogService } from '../../../src/domains/gateway/request-log.service.ts';
import { SupplyHealthProbeJob } from '../../../src/domains/supply/jobs/routing/health-probe.job.ts';
import { HealthProbeService } from '../../../src/domains/supply/routing/health-probe.service.ts';
import { keyPrincipal } from '../../gateway/harness.ts';
import { agreement, MODEL, startSupply, type Supply } from './harness.ts';

const ZERO = { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };
let s: Supply;
beforeAll(async () => {
  s = await startSupply();
});
afterAll(() => s.close());
beforeEach(async () => {
  await s.reset();
  await s.h.prisma.$executeRawUnsafe('TRUNCATE gateway_attempts, gateway_requests');
});

const chat = (body: object = {}) => s.h.chat({ model: MODEL, max_tokens: 40, ...body });
const idOf = (res: { headers: Record<string, unknown> }) => String(res.headers['x-request-id']);
const call = (method: 'GET' | 'POST', path: string, payload?: object) =>
  s.h.app.inject({
    method,
    url: `/api/admin${path}`,
    headers: { cookie: 'session=operator' },
    ...(payload ? { payload } : {}),
  });
const ok = async <T>(method: 'GET' | 'POST', path: string, payload?: object): Promise<T> => {
  const res = await call(method, path, payload);
  expect([200, 201], `${path}: ${res.payload}`).toContain(res.statusCode);
  return res.json<{ data: T }>().data;
};
const incidents = () => ok<SupplyIncidentDto[]>('GET', '/supply/incidents');
const health = async (accountId: string) =>
  (await ok<SupplySourceHealthDto[]>('GET', '/supply/health')).find(
    (source) => source.accountId === accountId,
  );

describe('reliability for procurement', () => {
  const HOUR = 3_600_000;
  const now = Date.UTC(2026, 5, 15, 12);
  const at = (hours: number) => new Date(now + hours * HOUR);
  const seen = async (
    accountId: string,
    rows: { hours: number; result?: GatewayAttemptResult; ms?: number; failureClass?: string }[],
  ) => {
    for (const { hours, result = 'success', ms = 100, failureClass } of rows) {
      const requestId = randomUUID();
      await s.h.prisma.gatewayRequest.create({
        data: {
          id: requestId,
          workspaceId: 'ws_1',
          modelId: MODEL,
          principalKind: 'apiKey',
          dialect: 'openai_chat',
          surface: 'api',
          funding: 'credits',
          stream: false,
          createdAt: at(hours),
        },
      });
      await s.h.prisma.gatewayAttempt.create({
        data: {
          requestId,
          sequence: 0,
          routeId: 'r',
          providerId: 'p',
          upstreamModel: 'm',
          startedAt: at(hours),
          totalMs: ms,
          result,
          reachedProvider: true,
          supplyAccountId: accountId,
          failureClass: failureClass ?? null,
        },
      });
    }
  };
  const read = (accountIds: string[], from = -24, to = 0) =>
    s.h.app
      .get<SupplyReliabilityPort>(SUPPLY_RELIABILITY_PORT)
      .reliability({ accountIds, from: at(from), to: at(to) });

  it('measures the range, and the last success and failure however old they are', async () => {
    await seen('busy', [
      { hours: -48, result: 'error', failureClass: 'AUTHENTICATION' },
      { hours: -24, ms: 100 },
      { hours: -3, ms: 301 },
      { hours: -2, result: 'timeout', ms: 9_000, failureClass: 'NETWORK_TIMEOUT' },
      { hours: -1, result: 'aborted', ms: 9_000 },
      // The end of the range is not part of it.
      { hours: 0, result: 'error', failureClass: 'POLICY_RESTRICTION' },
    ]);
    await seen('quiet', [{ hours: -90 }]);
    await seen('other', [{ hours: -1 }]);
    await s.h.prisma.supplyIncident.createMany({
      data: (['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const).map((status) => ({
        accountId: 'busy',
        failureClass: 'AUTHENTICATION',
        code: 'x',
        detail: 'x',
        status,
        openedAt: at(-2),
        lastSeenAt: at(-2),
        ...(status === 'RESOLVED'
          ? { resolvedAt: at(-1), resolvedByUserId: 'u' }
          : { openKey: status }),
        ...(status === 'ACKNOWLEDGED' ? { acknowledgedAt: at(-1), acknowledgedByUserId: 'u' } : {}),
      })),
    });
    const result = await read(['busy', 'quiet', 'never', 'busy']);
    expect([...result.keys()].sort()).toEqual(['busy', 'quiet']);
    expect(result.get('busy')).toEqual({
      attempts: 3,
      failures: 1,
      errorRateBps: 3_333,
      averageLatencyMs: 201,
      lastSuccessAt: at(-3).toISOString(),
      lastFailureClass: 'NETWORK_TIMEOUT',
      openIncidents: 2,
    });
    expect(result.get('quiet')).toEqual({
      attempts: 0,
      failures: 0,
      errorRateBps: null,
      averageLatencyMs: null,
      lastSuccessAt: at(-90).toISOString(),
      lastFailureClass: null,
      openIncidents: 0,
    });
    expect((await read(['busy'], -72, -24)).get('busy')).toMatchObject({
      attempts: 1,
      errorRateBps: 10_000,
      lastSuccessAt: null,
      lastFailureClass: 'AUTHENTICATION',
    });
    expect(await read([])).toEqual(new Map());
  });
});

describe('log lines of the attempts on an account', () => {
  it('name request, account, pool and capacity reservation', async () => {
    const lines: string[] = [];
    const spies = (['warn', 'error'] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation((line: unknown) => {
        lines.push(String(line));
      }),
    );
    try {
      await s.members({ a: {} });
      await s.control.faults({ accountId: 'a', serverError: 503 });
      const res = await chat();
      const attempts = await s.attempts(idOf(res));
      expect(attempts.length).toBeGreaterThan(0);
      for (const { capacityReservationId } of attempts) {
        expect(capacityReservationId).toBeTruthy();
        expect(lines).toContainEqual(
          expect.stringMatching(
            new RegExp(
              `^request=${idOf(res)} route=\\S+ account=a pool=pool_1 capacityReservation=${capacityReservationId} attempt error: upstream_error HTTP 503`,
            ),
          ),
        );
      }

      lines.length = 0;
      await s.control.faults({});
      await s.h.resetRedis();
      const { settle } = s.capacity.port;
      s.capacity.port.settle = async () => {
        throw new Error('database gone');
      };
      try {
        const served = await chat();
        const [attempt] = await s.attempts(idOf(served));
        expect(
          lines.find((line) =>
            line.startsWith(
              `request=${idOf(served)} route=${attempt!.routeId} account=a pool=pool_1 capacityReservation=${attempt!.capacityReservationId} could not settle capacity`,
            ),
          ),
        ).toBeDefined();
      } finally {
        s.capacity.port.settle = settle!;
      }

      lines.length = 0;
      s.capacity.refuse.set('a', 'quota_stale');
      const refused = await chat();
      expect(lines).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^request=${idOf(refused)} route=\\S+ account=a pool=pool_1 capacityReservation=- skipped: quota_stale$`,
          ),
        ),
      );
      const key = s.directory.keys.get('a')!;
      expect(lines.some((line) => line.includes(key))).toBe(false);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('decisions', () => {
  it('stores for every request who was asked, who was refused and why', async () => {
    await s.members({
      a: { pool: { memberPriority: 1 } },
      b: { pool: { memberPriority: 2 } },
      c: { pool: { memberPriority: 3 } },
      d: { routingEnabled: false },
      e: { agreementId: 'agr_2' },
    });
    s.directory.agreements.set('agr_2', agreement({ id: 'agr_2', apiDistributionAllowed: false }));
    await s.strategy('pool_1', 'PRIORITY');
    s.capacity.refuse.set('a', 'quota_stale');
    await s.control.faults({ accountId: 'b', rateLimit: { scope: 'account', resetSeconds: 60 } });
    const res = await chat();
    expect(res.statusCode).toBe(200);

    const decision = await ok<RoutingDecisionDto>('GET', `/supply/routing/decisions/${idOf(res)}`);
    expect(decision).toMatchObject({
      workspaceId: 'ws_1',
      modelId: MODEL,
      surface: 'api',
      outcome: 'SERVED',
      modelPolicy: { policyId: null, version: null, strategy: 'SUBSCRIPTION_PREFERRED' },
      poolPolicies: [{ poolId: 'pool_1', version: 1, strategy: 'PRIORITY' }],
      chosen: { accountId: 'c', poolId: 'pool_1' },
      attempts: 2,
      failovers: 1,
      omitted: 0,
    });
    expect(decision.candidates).toMatchObject([
      { accountId: 'a', rank: 1, eligible: true, skipped: 'quota_stale' },
      { accountId: 'b', rank: 2, eligible: true, skipped: null },
      { accountId: 'c', rank: 3, eligible: true, skipped: null },
      { accountId: 'd', rank: null, eligible: false, reason: 'account_state' },
      { accountId: 'e', eligible: false, reason: 'agreement_scope', clause: 'api_distribution' },
    ]);

    const spread = await ok<RoutingDistributionDto>('GET', '/supply/routing/distribution');
    expect(spread).toMatchObject({
      requests: { served: 1, failed: 0, noRoute: 0, withFailover: 1 },
      rows: [
        { accountId: 'c', attempts: 1, successes: 1, shareBps: 10_000 },
        { accountId: 'b', attempts: 1, successes: 0, failures: 1, shareBps: 0 },
      ],
    });
    expect(spread.refusals).toContainEqual({ reason: 'quota_stale', count: 1 });
    expect(spread.refusals).toContainEqual({ reason: 'agreement_scope', count: 1 });
  });

  it('contains no prompt, answer, credential or amount', async () => {
    await s.members({ a: {} });
    const marker = `marker-${randomUUID()}`;
    const res = await chat({ messages: [{ role: 'user', content: marker }] });
    const answer = res.json<{ choices: { message: { content: string } }[] }>();
    const row = await s.h.prisma.supplyRoutingDecision.findFirstOrThrow();
    const stored = JSON.stringify(row);
    for (const secret of [
      marker,
      answer.choices[0]!.message.content,
      s.directory.keys.get('a')!,
      'rate_1',
      s.supplier.url,
      'nitCost',
    ])
      expect(stored).not.toContain(secret);
  });

  it('pages and filters', async () => {
    await s.members({ a: {} });
    for (let i = 0; i < 3; i += 1) await chat();
    const seen: string[] = [];
    let cursor = '';
    do {
      const res = await call('GET', `/supply/routing/decisions?limit=2&accountId=a${cursor}`);
      const page = res.json<{ data: RoutingDecisionDto[]; nextCursor: string | null }>();
      seen.push(...page.data.map(({ requestId }) => requestId));
      cursor = page.nextCursor ? `&cursor=${page.nextCursor}` : '';
    } while (cursor);
    expect(new Set(seen).size).toBe(3);
    expect(await ok('GET', '/supply/routing/decisions?outcome=NO_ROUTE')).toEqual([]);
    expect((await call('GET', '/supply/routing/decisions/unknown')).statusCode).toBe(404);
  });
});

describe('simulator and preview', () => {
  const request = { modelId: MODEL, workspaceId: 'ws_1' };
  /** Everything a request would leave behind. */
  const traces = async () => ({
    decisions: await s.h.prisma.supplyRoutingDecision.count(),
    requests: await s.h.prisma.gatewayRequest.count(),
    incidents: await s.h.prisma.supplyIncident.count(),
    policies: await s.h.prisma.supplyRoutingPolicy.count(),
    accepted: (await s.control.state()).accounts.reduce((sum, a) => sum + a.accepted, 0),
    reserves: s.capacity.reserves.length,
    holds: s.capacity.holds.length,
    authorized: s.h.billing.authorized.length,
    audits: s.h.fakes.audits.length,
  });

  it('predicts what the next request does, and leaves no trace', async () => {
    await s.members({ a: {}, b: {}, c: {} });
    await chat();
    const before = await traces();
    const plan = await ok<RoutingPlanDto>('POST', '/supply/routing/simulate', request);
    await ok('POST', '/supply/routing/simulate', request);
    expect(await traces()).toEqual(before);
    expect(s.capacity.dryRuns).toHaveLength(6);
    expect(s.capacity.dryRuns.every(({ dryRun }) => dryRun === true)).toBe(true);

    const res = await chat();
    const [attempt] = await s.attempts(idOf(res));
    // The cursor was read, not moved.
    expect(plan.candidates[0]).toMatchObject({
      accountId: attempt?.supplyAccountId,
      accountName: `Account ${attempt?.supplyAccountId}`,
      synthetic: true,
      rank: 1,
    });
    expect(plan.routable).toBe(true);
    expect(plan.marginGuard).toBe('unknown');
    expect(plan.distribution.map(({ requests }) => requests).sort()).toEqual([33, 33, 34]);
  });

  it('applies the margin guard of the price in force', async () => {
    await s.members({ a: {} });
    const limit = {
      modelId: MODEL,
      scope: 'PUBLIC' as const,
      workspaceId: null,
      targetMarginBps: 4_000,
      discountBps: 0,
      maxLandedUnitCosts: ZERO,
    };
    s.limits.push(limit);
    const refused = await ok<RoutingPlanDto>('POST', '/supply/routing/simulate', request);
    expect(refused).toMatchObject({
      marginGuard: 'applied',
      routable: false,
      candidates: [{ accountId: 'a', eligible: false, reason: 'margin' }],
    });
    const max = { input: 9n, cachedInput: 9n, cacheWrite: 9n, output: 9n };
    s.limits.push({
      ...limit,
      scope: 'WORKSPACE',
      workspaceId: 'ws_1' as never,
      maxLandedUnitCosts: max,
    });
    expect(await ok('POST', '/supply/routing/simulate', request)).toMatchObject({ routable: true });
  });

  it('compares a draft with what is in force', async () => {
    await s.members({ a: { pool: { weight: 9 } }, b: { pool: { weight: 1 } } });
    const { id } = await ok<RoutingPolicyDto>('POST', '/supply/routing/policies', {
      scope: 'POOL',
      scopeId: 'pool_1',
      strategy: 'WEIGHTED',
    });
    const before = await traces();
    const path = `/supply/routing/policies/${id}/preview`;
    const preview = await ok<RoutingPreviewDto>('POST', path, request);
    expect(await traces()).toEqual(before);
    const spread = ({ distribution }: RoutingPlanDto) =>
      Object.fromEntries(distribution.map(({ accountId, requests }) => [accountId, requests]));
    expect(spread(preview.current)).toEqual({ a: 50, b: 50 });
    expect(spread(preview.proposed)).toEqual({ a: 90, b: 10 });
    expect(preview.blockedBy).toBeNull();
    s.directory.agreements.set('agr_1', agreement({ permittedRoutingStrategies: ['ROUND_ROBIN'] }));
    expect(await ok('POST', path, request)).toMatchObject({
      proposed: { routable: false },
      blockedBy: { code: 'STRATEGY_NOT_PERMITTED' },
    });
    // Without a model: one that the pool serves.
    expect(await ok('POST', path, { workspaceId: 'ws_1' })).toMatchObject({ modelId: MODEL });
  });

  it('knows no unknown workspace or model', async () => {
    for (const wrong of [{ workspaceId: 'nobody' }, { modelId: 'nothing' }])
      expect(
        (await call('POST', '/supply/routing/simulate', { ...request, ...wrong })).statusCode,
      ).toBe(404);
  });
});

describe('incidents', () => {
  it('are acknowledged and resolved by a named operator, without lifting any hold', async () => {
    await s.members({ a: {} });
    await s.control.faults({ authFailure: true });
    await chat();
    const [incident] = await incidents();
    expect(incident).toMatchObject({
      accountId: 'a',
      accountName: 'Account a',
      code: 'authentication_failed',
      status: 'OPEN',
      openHoldIds: ['hold_1'],
    });
    const path = `/supply/incidents/${incident!.id}`;
    expect(await ok('POST', `${path}/acknowledge`)).toMatchObject({
      status: 'ACKNOWLEDGED',
      acknowledgedBy: { userId: 'operator', name: 'operator' },
    });
    expect((await call('POST', `${path}/acknowledge`)).statusCode).toBe(409);
    expect((await call('POST', `${path}/resolve`, {})).statusCode).toBe(400);
    expect(await ok('POST', `${path}/resolve`, { resolution: 'key replaced' })).toMatchObject({
      status: 'RESOLVED',
      resolvedBy: { userId: 'operator' },
      resolution: 'key replaced',
      openHoldIds: ['hold_1'],
      allowedActions: [{ allowed: false }, { allowed: false }],
    });
    expect((await call('POST', `${path}/resolve`, { resolution: 'again' })).statusCode).toBe(409);
    expect(s.h.fakes.audits.map(({ action }) => action)).toEqual([
      'supply.incident.acknowledged',
      'supply.incident.resolved',
    ]);
    // Neither the hold nor the suspension has gone away.
    expect(s.capacity.holds).toHaveLength(1);
    expect(s.directory.views[0]?.accountState).toBe('SUSPENDED');
  });

  it('keep an account away from a model it does not serve, until they are resolved', async () => {
    await s.members({
      a: { pool: { memberPriority: 1 } },
      b: { pool: { memberPriority: 2 } },
    });
    await s.strategy('pool_1', 'PRIORITY');
    // The supplier no longer knows the model at this address.
    const route = { where: { modelId: MODEL, providerId: SYNTHETIC_PROVIDER.id } };
    const { upstreamModel } = await s.h.prisma.providerRoute.findFirstOrThrow(route);
    await s.h.prisma.providerRoute.updateMany({ ...route, data: { upstreamModel: 'gone' } });
    try {
      await chat();
    } finally {
      await s.h.prisma.providerRoute.updateMany({ ...route, data: { upstreamModel } });
    }
    const open = await incidents();
    expect(open).toHaveLength(2);
    expect(open).toContainEqual(
      expect.objectContaining({ accountId: 'a', code: 'unsupported_model', modelId: MODEL }),
    );
    s.capacity.reserves = [];
    expect((await chat()).statusCode).toBe(503);
    expect(s.capacity.reserves).toEqual([]);
    // Neither suspended nor held: the account may serve other models.
    expect(s.directory.transitions).toEqual([]);
    const own = open.find(({ accountId }) => accountId === 'a');
    await ok('POST', `/supply/incidents/${own!.id}/resolve`, { resolution: 'model is back' });
    expect((await chat()).statusCode).toBe(200);
    expect(s.capacity.asked).toEqual(['a']);
  });

  it('say when a stored credential cannot be read, without blaming the model', async () => {
    await s.members({ a: {} });
    s.directory.keys.delete('a');
    expect((await chat()).statusCode).toBeGreaterThanOrEqual(500);
    expect(await incidents()).toMatchObject([{ code: 'credential_unreadable', modelId: null }]);
  });
});

describe('health', () => {
  const probe = () => s.h.app.get(HealthProbeService).run();

  it('shows per account what traffic, checks, engine and agreement say', async () => {
    await s.members({ a: {}, b: {} });
    s.capacity.figures.set('a', { utilizationBps: 1_200 });
    await s.control.faults({ accountId: 'b', serverError: 503 });
    for (let i = 0; i < 4; i += 1) await chat();
    await s.control.faults({ accountId: 'b' });
    await probe();
    expect(await health('a')).toMatchObject({
      state: 'ACTIVE',
      synthetic: true,
      breaker: 'closed',
      authentication: 'valid',
      failures: 0,
      errorRateBps: 0,
      check: { ok: true, failureClass: null },
      capacity: { admits: true, utilizationBps: 1_200, holds: 0 },
      agreement: { status: 'APPROVED', valid: true },
      openIncidents: 0,
    });
    const b = await health('b');
    expect(b).toMatchObject({ errorRateBps: 10_000, lastFailureClass: 'TEMPORARY_UPSTREAM' });
    expect(b?.failures).toBeGreaterThan(0);
    s.directory.agreements.set('agr_1', agreement({ status: 'EXPIRED' }));
    expect(await health('a')).toMatchObject({ agreement: { status: 'EXPIRED', valid: false } });
  });

  it('checks for free: nothing is reserved and the supplier counts no request', async () => {
    await s.members({ a: {} });
    await probe();
    expect(s.capacity.reserves).toEqual([]);
    expect((await s.control.state()).accounts[0]?.accepted).toBe(0);
    expect(await s.h.prisma.gatewayAttempt.count()).toBe(0);
  });

  it('degrades after three failures in a row, and a good check undoes only that', async () => {
    await s.members({ a: {}, b: {} });
    const connection = s.h.app.get<SupplyConnectionPort>(SUPPLY_CONNECTION_PORT);
    const outage = vi
      .spyOn(connection, 'validate')
      .mockImplementation(async (accountId) =>
        accountId === 'a' ? { ok: false, failureClass: 'NETWORK_TIMEOUT' } : { ok: true },
      );
    await probe();
    await probe();
    expect(s.directory.transitions).toEqual([]);
    await probe();
    await probe();
    expect(s.directory.transitions).toMatchObject([{ accountId: 'a', to: 'DEGRADED' }]);
    expect(await incidents()).toMatchObject([{ code: 'health_check_failed', status: 'OPEN' }]);
    outage.mockRestore();
    await probe();
    expect(s.directory.transitions.at(-1)).toMatchObject({ accountId: 'a', to: 'ACTIVE' });
    // Degraded by someone else: not for a check to undo.
    s.directory.views[1]!.accountState = 'DEGRADED';
    await probe();
    expect(s.directory.views[1]!.accountState).toBe('DEGRADED');
  });

  it('degrades an account again that an operator activated during the outage', async () => {
    await s.members({ a: {} });
    const connection = s.h.app.get<SupplyConnectionPort>(SUPPLY_CONNECTION_PORT);
    const outage = vi
      .spyOn(connection, 'validate')
      .mockResolvedValue({ ok: false, failureClass: 'NETWORK_TIMEOUT' });
    const state = () => s.directory.views[0]!.accountState;
    for (let i = 0; i < 3; i += 1) await probe();
    expect(state()).toBe('DEGRADED');
    s.directory.views[0]!.accountState = 'ACTIVE';
    await probe();
    expect(state()).toBe('DEGRADED');
    await probe();
    expect(s.directory.transitions.map(({ to }) => to)).toEqual(['DEGRADED', 'DEGRADED']);
    outage.mockRestore();
    await probe();
    expect(state()).toBe('ACTIVE');
  });

  it('acts on a refused key like a request does, and never lifts the hold afterwards', async () => {
    await s.members({ a: {} });
    await s.control.faults({ authFailure: true });
    await probe();
    expect(s.directory.views[0]?.accountState).toBe('SUSPENDED');
    expect(s.capacity.holds).toEqual([{ scope: 'ACCOUNT', scopeId: 'a', cause: 'AUTHENTICATION' }]);
    expect(await health('a')).toMatchObject({ authentication: 'failed', openIncidents: 1 });
    await s.control.faults({});
    await probe();
    await probe();
    expect(s.directory.views[0]?.accountState).toBe('SUSPENDED');
    expect(s.capacity.holds).toHaveLength(1);
    expect(await incidents()).toMatchObject([{ status: 'OPEN', occurrences: 1 }]);
  });

  it('runs in the worker only', () => {
    const names: string[] = [];
    const jobs = {
      register: (name: string) => void names.push(name),
      schedule: (name: string, seconds: number) => void names.push(`${name} ${seconds}`),
    };
    const start = (role: string) =>
      new SupplyHealthProbeJob(role as never, jobs as never, null as never).onModuleInit();
    start('api');
    expect(names).toEqual([]);
    start('worker');
    expect(names).toEqual(['supply.health-probe', 'supply.health-probe 60']);
  });

  it('appears on the existing provider page, labelled as synthetic', async () => {
    await s.members({ a: {}, b: {} });
    await chat();
    await s.control.faults({ accountId: 'b', rateLimit: { scope: 'account', resetSeconds: 60 } });
    await chat();
    await chat();
    const page = await ok<GatewayHealthDto>('GET', '/gateway/health');
    const provider = page.providers.find(({ id }) => id === SYNTHETIC_PROVIDER.id);
    expect(provider).toMatchObject({ demo: true, supplyType: 'SUBSCRIPTION_CAPACITY' });
    const route = provider?.routes.find(({ modelId }) => modelId === MODEL);
    expect(route).toMatchObject({
      breaker: 'closed',
      // One account still takes requests.
      pausedUntil: null,
      accounts: { total: 2, paused: 1 },
      inFlight: 0,
    });
  });
});

it('refuses a key pasted into a text of an operator, in every route that stores one', async () => {
  const secret = 'syn_somebody_0123456789abcdef0123456789abcdef';
  const purchase = { amount: '10', purchasedAt: new Date().toISOString() };
  for (const [method, path, body, field] of [
    [
      'POST',
      '/supply/routing/policies',
      { scope: 'POOL', scopeId: 'p', strategy: 'PRIORITY', note: secret },
      'note',
    ],
    ['POST', '/supply/incidents/none/resolve', { resolution: `password: ${secret}` }, 'resolution'],
    ['POST', '/providers/none/credit-purchases', { ...purchase, note: secret }, 'note'],
    ['PATCH', '/providers/none', { name: secret }, 'name'],
  ] as const) {
    const res = await s.h.app.inject({
      method,
      url: `/api/admin${path}`,
      headers: { cookie: 'session=operator' },
      payload: body,
    });
    expect(res.statusCode, `${path}: ${res.payload}`).toBe(400);
    expect(res.json(), path).toMatchObject({
      error: { code: 'SECRET_NOT_ALLOWED', details: { field } },
    });
    expect(res.payload).not.toContain(secret);
  }
});

describe('what a stopped process leaves behind', () => {
  const HOURS = 3_600_000;
  const open = async (dispatched: boolean, age: number): Promise<string> => {
    const requestId = randomUUID();
    const log = s.h.app.get(RequestLogService);
    s.h.fakes.now = new Date(Date.now() - age);
    await log.open({
      requestId,
      principal: keyPrincipal,
      modelId: MODEL,
      dialect: 'openai_chat',
      surface: 'api',
      funding: 'wallet',
      stream: true,
    });
    if (dispatched) await log.dispatching(requestId, `res_${requestId}`);
    s.h.fakes.now = null;
    return requestId;
  };
  const read = (id: string) => s.h.prisma.gatewayRequest.findUniqueOrThrow({ where: { id } });
  const run = () => s.h.app.get(InterruptedRequestsJob).run();

  it('closes requests past their deadline without usage and without touching money', async () => {
    const lost = await open(true, 24 * HOURS);
    const unsent = await open(false, 24 * HOURS);
    const running = await open(true, 60_000);
    await run();
    await run();
    expect(await read(lost)).toMatchObject({
      status: 'INTERRUPTED',
      settlement: 'UNKNOWN',
      errorCode: 'interrupted',
      usageSource: 'unknown',
      inputTokens: 0,
      outputTokens: 0,
      completedAt: null,
      reservationId: `res_${lost}`,
    });
    expect(await read(unsent)).toMatchObject({ status: 'FAILED', errorCode: 'abandoned' });
    expect(await read(running)).toMatchObject({ status: 'PENDING', settlement: 'HELD' });
    // The job that repeats settlements leaves them alone too.
    await s.h.app.get(GatewayJobsService).confirmSettlements();
    expect(s.h.billing.settled).toEqual([]);
    expect(s.h.billing.released).toEqual([]);
    const page = await ok<GatewayHealthDto>('GET', '/gateway/health');
    expect(page.recentFailures).toContainEqual(
      expect.objectContaining({ requestId: lost, status: 'INTERRUPTED' }),
    );
  });

  it('repeats the settlement of a capacity request with the costs it had', async () => {
    await s.members({ a: {} });
    s.cost.costs = {
      unitCosts: { input: 7n, cachedInput: 7n, cacheWrite: 7n, output: 7n },
      incrementalUnitCosts: { ...ZERO, perRequest: 3n },
      costRateId: 'rate_7',
    };
    s.h.billing.settleFailures = 3;
    const res = await chat();
    expect(res.statusCode).toBe(200);
    expect(s.h.billing.settled).toEqual([]);
    s.h.fakes.now = new Date(Date.now() + 2 * 60_000);
    await s.h.app.get(GatewayJobsService).confirmSettlements();
    s.h.fakes.now = null;
    expect(s.h.billing.settled).toMatchObject([
      {
        outcome: 'completed',
        attempts: [
          {
            supplyAccountId: 'a',
            costBasis: 'FIXED_CAPACITY',
            costRateId: 'rate_7',
            landedUnitCosts: { input: 0n, perRequest: 3n },
            planningUnitCosts: { input: 7n, output: 7n },
            capacityReservationId: `cap:${idOf(res)}:0`,
          },
        ],
      },
    ]);
  });
});

describe('an account that may go beyond its bundle', () => {
  const PLANNING = { input: 7n, cachedInput: 7n, cacheWrite: 7n, output: 7n };
  const METERED = { input: 40n, cachedInput: 40n, cacheWrite: 40n, output: 90n };
  beforeEach(async () => {
    await s.members({ a: { agreementId: 'agr_hybrid' } });
    const terms = agreement({ id: 'agr_hybrid', overflowCap: 1_000_000n });
    s.directory.agreements.set(terms.id, terms);
    s.directory.hybrid.add('a');
    s.cost.costs = {
      unitCosts: PLANNING,
      incrementalUnitCosts: ZERO,
      costRateId: 'rate_7',
      overflowUnitCosts: METERED,
    };
  });
  const settledLate = async () => {
    s.h.billing.settleFailures = 3;
    const res = await chat();
    expect(res.statusCode, res.payload).toBe(200);
    expect(s.h.billing.settled).toEqual([]);
    s.h.fakes.now = new Date(Date.now() + 2 * 60_000);
    await s.h.app.get(GatewayJobsService).confirmSettlements();
    s.h.fakes.now = null;
    const [attempt] = s.h.billing.settled[0]!.attempts;
    expect(attempt).toMatchObject({
      costBasis: 'FIXED_CAPACITY',
      supplyAccountId: 'a',
      capacityReservationId: `cap:${idOf(res)}:0`,
    });
    return attempt!;
  };

  it('is billed with its split and rate, at once and when the settlement comes late', async () => {
    const overage = {
      split: 'KNOWN' as const,
      usage: { ...emptyUsage('provider'), outputTokens: 3 },
      heldCost: 900n,
    };
    s.capacity.overage = overage;
    const expected = { ...overage, unitCosts: METERED };
    const res = await chat();
    expect(s.capacity.reserves[0]?.overflow).toEqual({ unitCosts: METERED, costRateId: 'rate_7' });
    expect(s.h.billing.settled[0]?.attempts[0]).toMatchObject({
      overage: expected,
      capacityReservationId: `cap:${idOf(res)}:0`,
    });
    s.h.billing.reset();
    expect((await settledLate()).overage).toEqual(expected);
  });

  it('is billed as unknown when the engine never answered, also when it comes late', async () => {
    s.capacity.settleFails = true;
    expect((await settledLate()).overage).toEqual({
      split: 'UNKNOWN',
      usage: null,
      heldCost: 0n,
      unitCosts: METERED,
    });
  });

  it('is held against the margin at the metered rate, not only at the planning rate', async () => {
    s.h.billing.maxLandedUnitCosts = METERED;
    expect((await chat()).statusCode).toBe(200);
    // Above the planning rate, one unit below the metered one.
    s.h.billing.maxLandedUnitCosts = { ...METERED, output: METERED.output - 1n };
    expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    // Without a permission to go beyond, only the bundle counts.
    s.directory.hybrid.clear();
    expect((await chat()).statusCode).toBe(200);
    expect(s.capacity.reserves.at(-1)).not.toHaveProperty('overflow');
  });
});
