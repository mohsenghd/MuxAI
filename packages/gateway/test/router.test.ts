import type {
  CanonicalStreamEvent,
  ProviderAdapter,
  ProviderKind,
  RouteAttempt,
} from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDemoAdapter,
  createOpenAiCompatibleAdapter,
  executeChat,
  selectRoutes,
  withinMarginGuard,
} from '../src/index.ts';
import type { AdapterRegistry, RouteCandidate } from '../src/index.ts';
import { CAPABILITIES, COSTS, drain, request, route, textOf } from './helpers.ts';
import { chunk, DONE, startMockUpstream } from './mock-upstream.ts';
import type { MockUpstream } from './mock-upstream.ts';

const adapters: AdapterRegistry = new Map<ProviderKind, ProviderAdapter>([
  ['demo', createDemoAdapter()],
  ['openai_compatible', createOpenAiCompatibleAdapter({ mode: 'demo' })],
]);
const failing = (id: string, behavior: string, extra: Partial<RouteCandidate> = {}) =>
  route(id, { options: { behavior }, ...extra });

async function execute(
  routes: RouteCandidate[],
  text = 'Hello',
  signal?: AbortSignal,
): Promise<{ events: CanonicalStreamEvent[]; attempts: RouteAttempt[] }> {
  const run = executeChat({
    routes,
    adapters,
    request: request(text),
    requestId: 'r',
    ...(signal ? { signal } : {}),
  });
  const events = await drain(run.events);
  return { events, attempts: run.attempts };
}
const results = (attempts: RouteAttempt[]) =>
  attempts.map((a) => [a.routeId, a.result, a.reachedProvider]);

describe('selection', () => {
  const select = (
    candidates: RouteCandidate[],
    max: typeof COSTS | null = null,
    required: ('tools' | 'vision')[] = [],
  ) => selectRoutes(candidates, { adapters, required, maxLandedUnitCosts: max });

  it('orders by priority, then deterministically by ID', () => {
    const { eligible } = select([
      route('b', { priority: 2 }),
      route('c', { priority: 1 }),
      route('a', { priority: 2 }),
    ]);
    expect(eligible.map((r) => r.routeId)).toEqual(['c', 'a', 'b']);
  });

  it('rejects disabled, unhealthy, incapable and adapterless routes', () => {
    const { eligible, rejected } = select(
      [
        route('ok', { capabilities: { ...CAPABILITIES, vision: true } }),
        route('off', { enabled: false }),
        route('sick', { healthy: false }),
        route('blind'),
        route('alien', { providerKind: 'bedrock' }),
      ],
      null,
      ['vision'],
    );
    expect(eligible.map((r) => r.routeId)).toEqual(['ok']);
    expect(rejected).toEqual([
      { routeId: 'off', reason: 'disabled' },
      { routeId: 'sick', reason: 'unhealthy' },
      { routeId: 'blind', reason: 'capability' },
      { routeId: 'alien', reason: 'no_adapter' },
    ]);
  });

  it('applies the margin guard per dimension; equality passes, unknown cost does not', () => {
    const { eligible, rejected } = select(
      [
        route('equal'),
        route('dear', { landedUnitCosts: { ...COSTS, output: COSTS.output + 1n } }),
        route('unknown', { landedUnitCosts: null, costVersionId: null }),
      ],
      COSTS,
    );
    expect(eligible.map((r) => r.routeId)).toEqual(['equal']);
    expect(rejected.map((r) => r.reason)).toEqual(['margin', 'cost_unknown']);
    expect(select([route('unknown', { landedUnitCosts: null })]).eligible).toHaveLength(1);
    expect(withinMarginGuard({ ...COSTS, perRequest: 1n }, COSTS)).toBe(false);
  });
});

describe('execution', () => {
  it('serves from the first route and snapshots its cost version', async () => {
    const { events, attempts } = await execute([route('a'), route('b')]);
    expect(events[0]).toEqual({ type: 'start', routeId: 'a' });
    expect(events.slice(-2).map((e) => e.type)).toEqual(['usage', 'finish']);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      routeId: 'a',
      providerId: 'provider-a',
      upstreamModel: 'upstream-a',
      result: 'success',
      reachedProvider: true,
      landedUnitCosts: COSTS,
      costVersionId: 'cost-a',
      usage: { source: 'provider' },
    });
    expect(attempts[0]?.firstByteMs).not.toBeNull();
  });

  it('fails over before the first content event and records every attempt', async () => {
    const { events, attempts } = await execute([
      failing('a', 'connection_error'),
      failing('b', 'rate_limit'),
      route('c'),
    ]);
    expect(events.filter((e) => e.type === 'start')).toEqual([{ type: 'start', routeId: 'c' }]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(results(attempts)).toEqual([
      ['a', 'error', false],
      ['b', 'rate_limited', true],
      ['c', 'success', true],
    ]);
  });

  it('never replays after partial content', async () => {
    const { events, attempts } = await execute([failing('a', 'partial_error'), route('b')]);
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'text_delta',
      'text_delta',
      'text_delta',
      'error',
    ]);
    expect(results(attempts)).toEqual([['a', 'error', true]]);
  });

  it('times out waiting for first content and fails over', async () => {
    const { events, attempts } = await execute([
      failing('a', 'timeout', { firstContentTimeoutMs: 60 }),
      route('b'),
    ]);
    expect(events.at(-1)?.type).toBe('finish');
    expect(results(attempts)).toEqual([
      ['a', 'timeout', true],
      ['b', 'success', true],
    ]);
    expect(attempts[0]?.totalMs).toBeGreaterThanOrEqual(50);
  });

  it('ends a stalled stream with a timeout error', async () => {
    const { events, attempts } = await execute([
      failing('a', 'stall', { idleTimeoutMs: 60 }),
      route('b'),
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: 'upstream_timeout' } });
    expect(results(attempts)).toEqual([['a', 'timeout', true]]);
  });

  it('does not depend on the adapter honouring its signal', async () => {
    const deaf: ProviderAdapter = {
      kind: 'demo',
      // eslint-disable-next-line require-yield
      chat: async function* () {
        await new Promise(() => undefined);
      },
      healthCheck: async () => ({ ok: true, latencyMs: 0 }),
    };
    const run = executeChat({
      routes: [route('a', { firstContentTimeoutMs: 40 })],
      adapters: new Map([['demo', deaf]]),
      request: request(),
      requestId: 'r',
    });
    expect(await drain(run.events)).toMatchObject([
      { type: 'error', error: { code: 'upstream_timeout' } },
    ]);
  });

  it('bounds the number of attempts and returns the last error without operator detail', async () => {
    const { events, attempts } = await execute(
      ['a', 'b', 'c', 'd'].map((id) => failing(id, 'error')),
    );
    expect(attempts).toHaveLength(3);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { name: 'GatewayError', code: 'upstream_error' },
    });
    expect(JSON.stringify(events[0])).not.toContain('scripted');
  });

  it('reports no eligible route when there is none', async () => {
    const { events, attempts } = await execute([]);
    expect(events).toMatchObject([{ type: 'error', error: { code: 'no_eligible_route' } }]);
    expect(attempts).toEqual([]);
  });

  it('stops without failover when the caller aborts', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const { events, attempts } = await execute(
      [failing('a', 'timeout'), route('b')],
      'x',
      controller.signal,
    );
    expect(events).toEqual([]);
    expect(results(attempts)).toEqual([['a', 'aborted', true]]);
  });

  it('marks the attempt aborted when the consumer walks away', async () => {
    const run = executeChat({ routes: [route('a')], adapters, request: request(), requestId: 'r' });
    for await (const event of run.events) if (event.type === 'text_delta') break;
    expect(results(run.attempts)).toEqual([['a', 'aborted', true]]);
  });
});

describe('execution against an HTTP upstream', () => {
  let upstream: MockUpstream;
  beforeAll(async () => {
    upstream = await startMockUpstream();
  });
  afterAll(() => upstream.close());
  const http = (id: string) =>
    route(id, {
      providerKind: 'openai_compatible',
      baseUrl: upstream.baseUrl,
      credentials: { apiKey: 'k' },
    });

  it('fails over from HTTP 429 and 500 to a working route', async () => {
    upstream.enqueue({ status: 429, json: {} });
    upstream.enqueue({ status: 500, json: {} });
    upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
    const { events, attempts } = await execute([http('a'), http('b'), http('c')]);
    expect(textOf(events)).toBe('ok');
    expect(attempts.map((a) => a.result)).toEqual(['rate_limited', 'error', 'success']);
    expect(attempts[2]?.usage).toBeNull();
  });

  it('issues exactly one upstream request when the stream is cut after content', async () => {
    const before = upstream.requests.length;
    upstream.enqueue({ steps: [chunk({ content: 'half' }), { destroy: true }] });
    const { events } = await execute([http('a'), http('b')]);
    expect(events.map((e) => e.type)).toEqual(['start', 'text_delta', 'error']);
    expect(upstream.requests.length).toBe(before + 1);
  });

  it('stops at a request the provider rejects as invalid', async () => {
    upstream.enqueue({ status: 400, json: {} });
    const { events, attempts } = await execute([http('a'), http('b')]);
    expect(events).toMatchObject([{ type: 'error', error: { code: 'invalid_request' } }]);
    expect(attempts).toHaveLength(1);
  });
});
