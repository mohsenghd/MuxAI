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
  executeEmbedding,
  MemoryRouteStateStore,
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
  extra: Partial<Parameters<typeof executeChat>[0]> = {},
): Promise<{ events: CanonicalStreamEvent[]; attempts: RouteAttempt[] }> {
  const run = executeChat({
    routes,
    adapters,
    request: request(text),
    requestId: 'r',
    ...(signal ? { signal } : {}),
    retry: { backoffMs: 5 },
    ...extra,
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

  it('checks the context window against prompt plus output', () => {
    const small = route('small', { contextWindow: 1_000 });
    const pick = (contextTokens: number) =>
      selectRoutes([small, route('unknown')], {
        adapters,
        required: [],
        maxLandedUnitCosts: null,
        contextTokens,
      });
    expect(pick(1_000).eligible).toHaveLength(2);
    expect(pick(1_001).rejected).toEqual([{ routeId: 'small', reason: 'context_window' }]);
  });

  it('does not offer a chat-only adapter for embeddings', () => {
    const chatOnly: ProviderAdapter = {
      kind: 'demo',
      chat: createDemoAdapter().chat,
      healthCheck: createDemoAdapter().healthCheck,
    };
    const { rejected } = selectRoutes(
      [route('a', { capabilities: { ...CAPABILITIES, embeddings: true } })],
      {
        adapters: new Map([['demo', chatOnly]]),
        required: ['embeddings'],
        maxLandedUnitCosts: null,
      },
    );
    expect(rejected).toEqual([{ routeId: 'a', reason: 'no_adapter' }]);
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
      ['a', 'b', 'c', 'd', 'e'].map((id) => failing(id, 'error')),
    );
    expect(attempts.map((a) => a.routeId)).toEqual(['a', 'b', 'c', 'd']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { name: 'GatewayError', code: 'upstream_error' },
    });
    expect(JSON.stringify(events[0])).not.toContain('scripted');
  });

  it('retries a single route once after a pause, but never after a timeout', async () => {
    expect((await execute([failing('a', 'error')])).attempts).toHaveLength(2);
    const slow = await execute([failing('a', 'timeout', { firstContentTimeoutMs: 40 })]);
    expect(slow.attempts).toHaveLength(1);
    expect(slow.events).toMatchObject([{ error: { code: 'upstream_timeout' } }]);
  });

  it('skips a route at its concurrency limit and frees the slot afterwards', async () => {
    const state = new MemoryRouteStateStore();
    const busy = route('a', { maxConcurrency: 1 });
    await state.acquire({ routeId: 'a', leaseId: 'other', maxConcurrency: 1, ttlMs: 60_000 });
    const first = await execute([busy, route('b')], 'x', undefined, { state });
    expect(first.attempts.map((a) => a.routeId)).toEqual(['b']);
    expect((await execute([busy], 'x', undefined, { state })).events).toMatchObject([
      { error: { code: 'no_eligible_route' } },
    ]);
    await state.release(
      { routeId: 'a', leaseId: 'other', maxConcurrency: 1, ttlMs: 1 },
      { kind: 'neutral' },
    );
    expect((await execute([busy], 'x', undefined, { state })).attempts).toHaveLength(1);
    expect((await state.snapshot(['a'])).get('a')?.inFlight).toBe(0);
  });

  it('opens the breaker after repeated failures and stops calling the route', async () => {
    const state = new MemoryRouteStateStore();
    for (let i = 0; i < 3; i += 1)
      await execute([failing('a', 'error')], 'x', undefined, { state });
    const { attempts } = await execute([failing('a', 'error'), route('b')], 'x', undefined, {
      state,
    });
    expect(attempts.map((a) => a.routeId)).toEqual(['b']);
    expect((await state.snapshot(['a'])).get('a')?.breaker).toBe('open');
  });

  it('does not let a prompt directive open the breaker', async () => {
    const state = new MemoryRouteStateStore();
    for (let i = 0; i < 6; i += 1) {
      const { events } = await execute([route('a')], '[[demo:error]]', undefined, { state });
      expect(events.at(-1)?.type).toBe('error');
    }
    expect((await state.snapshot(['a'])).get('a')).toMatchObject({
      breaker: 'closed',
      failures: 0,
    });
  });

  it('runs embeddings through the same path, including failover', async () => {
    const run = executeEmbedding({
      routes: [route('a', { providerKind: 'openai_compatible' }), route('b')],
      adapters,
      request: { model: 'm', input: ['one', 'two'] },
      requestId: 'r',
    });
    const events = [];
    for await (const event of run.events) events.push(event);
    expect(events.map((e) => e.type)).toEqual(['start', 'embeddings', 'usage', 'finish']);
    expect(run.attempts.map((a) => a.result)).toEqual(['error', 'success']);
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

  it('records no attempt when the caller left before anything was sent', async () => {
    const controller = new AbortController();
    const released: unknown[] = [];
    class LateStore extends MemoryRouteStateStore {
      override async acquire(...args: Parameters<MemoryRouteStateStore['acquire']>) {
        const answer = await super.acquire(...args);
        controller.abort();
        return answer;
      }
      override async release(...args: Parameters<MemoryRouteStateStore['release']>) {
        released.push(args[1]);
        await super.release(...args);
      }
    }
    const { events, attempts } = await execute([route('a')], 'x', controller.signal, {
      state: new LateStore(),
    });
    expect(events).toEqual([]);
    expect(attempts).toEqual([]);
    expect(released).toEqual([{ kind: 'neutral' }]);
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

  it('honours Retry-After within the request and gives up when it is too long', async () => {
    upstream.enqueue({ status: 429, headers: { 'retry-after': '1' }, json: {} });
    upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
    const startedAt = Date.now();
    const short = await execute([http('a')]);
    expect(textOf(short.events)).toBe('ok');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_000);

    upstream.enqueue({ status: 429, headers: { 'retry-after': '60' }, json: {} });
    const long = await execute([http('a')]);
    expect(long.attempts).toHaveLength(1);
    expect(long.events).toMatchObject([
      { type: 'error', error: { details: { retryAfterSeconds: 60 } } },
    ]);
  });

  it('stops at a request the provider rejects as invalid', async () => {
    upstream.enqueue({ status: 400, json: {} });
    const { events, attempts } = await execute([http('a'), http('b')]);
    expect(events).toMatchObject([{ type: 'error', error: { code: 'invalid_request' } }]);
    expect(attempts).toHaveLength(1);
  });
});
