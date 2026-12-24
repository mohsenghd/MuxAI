import { emptyUsage, GatewayError } from '@muxai/contracts';
import type {
  CanonicalStreamEvent,
  CapacityReserveInput,
  CapacityReserveResult,
  CapacitySettleInput,
  ProviderAdapter,
  ProviderKind,
  SupplyFailureClass,
} from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import {
  executeChat,
  MemoryRouteStateStore,
  routeStateKey,
  UpstreamError,
} from '../../src/index.ts';
import { eventStreamMessages } from '../../src/adapters/aws-event-stream.ts';
import { malformed } from '../../src/adapters/http.ts';
import type { RouteCandidate, SupplyExecution, UpstreamErrorOptions } from '../../src/index.ts';
import { drain, request, route, textOf } from '../helpers.ts';
import { source } from './fixtures.ts';

const usage = { ...emptyUsage('provider'), inputTokens: 3, outputTokens: 2, requests: 1 };
const counted = { ...emptyUsage('estimated'), inputTokens: 4, outputTokens: 4, requests: 1 };

type Script = (signal: AbortSignal | undefined) => AsyncIterable<CanonicalStreamEvent>;
const answer: Script = async function* () {
  yield { type: 'text_delta', text: 'Hi' };
  yield { type: 'usage', usage };
  yield { type: 'finish', reason: 'stop' };
};
const fail = (
  failureClass: SupplyFailureClass | null,
  options: UpstreamErrorOptions = {},
): Script =>
  async function* () {
    yield {
      type: 'error',
      error: new UpstreamError('upstream_error', 'The model provider returned an error.', {
        answeredStatus: 500,
        ...(failureClass ? { failureClass } : {}),
        ...options,
      }),
    };
  };

/** Counts how each reservation ends and lets a test script the engine and the supplier. */
class Bench {
  calls: string[] = [];
  reserves: CapacityReserveInput[] = [];
  settles: CapacitySettleInput[] = [];
  releases: string[] = [];
  failures: [string, SupplyFailureClass][] = [];
  refusals: string[] = [];
  dispatched: { account: string; credentials: Record<string, string> }[] = [];
  scripts = new Map<string, Script[]>();
  reserve: (input: CapacityReserveInput) => CapacityReserveResult | Error = (input) => ({
    ok: true,
    reservationId: `cap:${input.source.accountId}:${input.attempt}`,
    expiresAt: '',
  });
  mark = async (): Promise<boolean> => true;
  credentials = async (id: string): Promise<Record<string, string>> => ({ apiKey: `key-${id}` });
  recheck: SupplyExecution['recheck'];
  readonly state = new MemoryRouteStateStore();

  readonly adapter: ProviderAdapter = {
    kind: 'demo',
    chat: (_req, ctx) => {
      const account = ctx.credentials.apiKey?.replace('key-', '') ?? ctx.routeId;
      this.calls.push(`call:${account}`);
      this.dispatched.push({ account, credentials: ctx.credentials });
      return (this.scripts.get(account)?.shift() ?? answer)(ctx.signal);
    },
    healthCheck: async () => ({ ok: true, latencyMs: 0 }),
  };

  execution(): SupplyExecution {
    return {
      capacity: {
        reserve: async (input) => {
          this.calls.push(`reserve:${input.source.accountId}`);
          const result = this.reserve(input);
          if (result instanceof Error) throw result;
          if (result.ok) this.reserves.push(input);
          return result;
        },
        markDispatched: async () => {
          this.calls.push('mark');
          return this.mark();
        },
        settle: async (input) => {
          this.calls.push('settle');
          this.settles.push(input);
          return { state: 'SETTLED', usageSource: null, confidence: null };
        },
        release: async (id) => {
          this.calls.push('release');
          this.releases.push(id);
        },
      },
      credentialsOf: async (id) => {
        this.calls.push(`credentials:${id}`);
        return this.credentials(id);
      },
      modelId: 'm',
      workspaceId: 'ws_1',
      estimate: { requests: 1, inputTokens: 10, maxOutputTokens: 20 },
      countedUsage: () => counted,
      onRefused: (_route, reason) => void this.refusals.push(reason),
      onFailure: async (r, failureClass) =>
        void this.failures.push([r.source?.accountId ?? '', failureClass]),
      ...(this.recheck ? { recheck: this.recheck } : {}),
    };
  }

  start(
    routes: RouteCandidate[],
    signal?: AbortSignal,
    supply: SupplyExecution | null = this.execution(),
  ) {
    return executeChat({
      routes,
      adapters: new Map<ProviderKind, ProviderAdapter>([['demo', this.adapter]]),
      request: request(),
      requestId: 'req',
      retry: { backoffMs: 1 },
      state: this.state,
      ...(supply ? { supply } : {}),
      ...(signal ? { signal } : {}),
    });
  }
  async run(routes: RouteCandidate[], signal?: AbortSignal) {
    const execution = this.start(routes, signal);
    const events = await drain(execution.events);
    this.expectBalanced();
    return { events, attempts: execution.attempts };
  }
  /** Exactly one settle or release for every reservation. */
  expectBalanced(): void {
    const ended = [...this.settles.map((s) => s.reservationId), ...this.releases].sort();
    const reserved = this.reserves.map((r) => `cap:${r.source.accountId}:${r.attempt}`).sort();
    expect(ended).toEqual(reserved);
  }
  accounts = () => this.dispatched.map((d) => d.account);
}
const errorOf = (events: CanonicalStreamEvent[]) => {
  const last = events.at(-1);
  return last?.type === 'error' ? last.error.code : null;
};

describe('attempts on capacity sources', () => {
  it('reserves, fetches the credential, marks, calls and settles, in this order', async () => {
    const bench = new Bench();
    const { events, attempts } = await bench.run([source('a'), source('b')]);
    expect(textOf(events)).toBe('Hi');
    expect(bench.calls).toEqual(['reserve:a', 'credentials:a', 'mark', 'call:a', 'settle']);
    expect(bench.reserves[0]).toMatchObject({
      requestId: 'req',
      attempt: 0,
      modelId: 'm',
      workspaceId: 'ws_1',
      holdForMs: 5_000,
      source: { accountId: 'a', poolId: 'pool_1' },
    });
    expect(bench.settles).toEqual([
      { reservationId: 'cap:a:0', reachedProvider: true, definitiveError: false, usage },
    ]);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      result: 'success',
      supplyAccountId: 'a',
      costBasis: 'FIXED_CAPACITY',
      costRateId: 'rate-a',
      capacityReservationId: 'cap:a:0',
      failureClass: null,
      planningUnitCosts: { output: 200n },
      landedUnitCosts: { output: 0n },
    });
  });

  it('settles with the gateway count when a complete answer has no usage', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      async function* () {
        yield { type: 'text_delta', text: 'Hi' };
        yield { type: 'finish', reason: 'stop' };
      },
    ]);
    const { attempts } = await bench.run([source('a')]);
    expect(bench.settles[0]?.usage).toEqual(counted);
    expect(attempts[0]?.usage).toEqual(counted);
  });

  it('goes to the next source on a refusal, without a penalty or an attempt', async () => {
    const bench = new Bench();
    bench.reserve = (input) =>
      input.source.accountId === 'a'
        ? { ok: false, reason: 'capacity', limitedBy: { kind: 'none' }, resetsAt: null }
        : { ok: true, reservationId: `cap:b:${input.attempt}`, expiresAt: '' };
    const { attempts } = await bench.run([source('a'), source('b')]);
    expect(bench.refusals).toEqual(['capacity']);
    expect(attempts.map((a) => a.supplyAccountId)).toEqual(['b']);
    expect(bench.reserves[0]?.attempt).toBe(0);
    const key = routeStateKey(source('a'));
    expect((await bench.state.snapshot([key])).get(key)).toMatchObject({
      samples: 0,
      failures: 0,
      inFlight: 0,
    });
  });

  it('answers no_eligible_route when every source refuses', async () => {
    const bench = new Bench();
    bench.reserve = () => ({
      ok: false,
      reason: 'concurrency',
      limitedBy: { kind: 'none' },
      resetsAt: null,
    });
    const { events, attempts } = await bench.run([source('a'), source('b')]);
    expect(errorOf(events)).toBe('no_eligible_route');
    expect(attempts).toEqual([]);
  });

  it('fails over on a temporary error and settles both attempts', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [fail('TEMPORARY_UPSTREAM')]);
    const { events, attempts } = await bench.run([source('a'), source('b')]);
    expect(textOf(events)).toBe('Hi');
    expect(attempts.map((a) => [a.supplyAccountId, a.result, a.failureClass])).toEqual([
      ['a', 'error', 'TEMPORARY_UPSTREAM'],
      ['b', 'success', null],
    ]);
    // What the engine books for an answered error: the request and the reserved input.
    expect(attempts[0]?.usage).toEqual({
      ...emptyUsage('estimated'),
      inputTokens: 10,
      requests: 1,
    });
    expect(bench.reserves.map((r) => r.attempt)).toEqual([0, 1]);
    expect(bench.settles[0]).toMatchObject({
      reachedProvider: true,
      definitiveError: true,
      usage: null,
      failure: 'TEMPORARY_UPSTREAM',
    });
  });

  it('retries the same source with a new reservation', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [fail('TEMPORARY_UPSTREAM')]);
    const { events } = await bench.run([source('a')]);
    expect(textOf(events)).toBe('Hi');
    expect(bench.reserves.map((r) => r.attempt)).toEqual([0, 1]);
  });

  it('releases everything of a call that never left the gateway', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      async function* () {
        yield {
          type: 'error',
          error: new UpstreamError('upstream_error', 'unreachable', { reachedProvider: false }),
        };
      },
    ]);
    await bench.run([source('a'), source('b')]);
    expect(bench.settles[0]).toMatchObject({ reachedProvider: false, definitiveError: false });
  });

  it('does not count a timeout as an answer', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      async function* (signal) {
        await new Promise((resolve) => signal?.addEventListener('abort', resolve));
        yield { type: 'finish', reason: 'stop' };
      },
    ]);
    const { attempts } = await bench.run([source('a', {}, { firstContentTimeoutMs: 30 })]);
    // Unknown, so that billing keeps the customer's hold until someone knows.
    expect(attempts[0]).toMatchObject({
      result: 'timeout',
      failureClass: 'NETWORK_TIMEOUT',
      usage: null,
    });
    expect(bench.settles).toMatchObject([
      { reachedProvider: true, definitiveError: false, usage: null },
    ]);
  });

  it('settles a stream cut after content once, and does not fail over', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      async function* () {
        yield { type: 'text_delta', text: 'Hal' };
        throw new Error('socket closed');
      },
    ]);
    const { events, attempts } = await bench.run([source('a'), source('b')]);
    expect(errorOf(events)).toBe('upstream_error');
    expect(bench.accounts()).toEqual(['a']);
    expect(attempts).toMatchObject([{ result: 'error', usage: counted }]);
    // The supplier ended it: what was delivered is what was produced.
    expect(bench.settles).toMatchObject([{ definitiveError: false, usage: counted }]);
  });

  it('claims no count when its own timeout ends an answer that has begun', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      async function* (signal) {
        yield { type: 'text_delta', text: 'Hal' };
        await new Promise((resolve) => signal?.addEventListener('abort', resolve));
      },
    ]);
    const { attempts } = await bench.run([source('a', {}, { idleTimeoutMs: 30 })]);
    expect(attempts).toMatchObject([{ result: 'timeout' }]);
    expect(bench.settles).toMatchObject([{ definitiveError: false, usage: null }]);
  });

  it('claims no count when it stops reading a malformed answer', async () => {
    const cut = async (error: UpstreamError) => {
      const bench = new Bench();
      bench.credentials = async (id) => ({ apiKey: `key-${id}`, token: 'token-0123456789' });
      bench.scripts.set('a', [
        async function* () {
          yield { type: 'text_delta', text: 'Hal' };
          throw error;
        },
      ]);
      const { events, attempts } = await bench.run([source('a'), source('b')]);
      expect(errorOf(events)).toBe('upstream_error');
      expect(bench.accounts()).toEqual(['a']);
      return { attempts, usage: bench.settles[0]?.usage };
    };
    // Also when the error is written anew because it repeats the key.
    for (const detail of ['chunk is not an object', 'bad chunk token-0123456789']) {
      const { attempts, usage: settled } = await cut(malformed(detail));
      expect(settled).toBeNull();
      expect(attempts).toMatchObject([{ result: 'error', failureClass: 'TEMPORARY_UPSTREAM' }]);
    }
    // The supplier closed the connection in the middle of a message.
    const half = async function* () {
      yield new Uint8Array(5);
    };
    const error = await eventStreamMessages(half())
      .next()
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ stoppedByUs: false });
    expect((await cut(error as UpstreamError)).usage).toEqual(counted);
  });

  it('takes the figure of the supplier also for an answer that it broke off', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      async function* () {
        yield { type: 'text_delta', text: 'Hal' };
        yield { type: 'usage', usage };
        throw new Error('socket closed');
      },
    ]);
    await bench.run([source('a')]);
    expect(bench.settles).toMatchObject([{ usage }]);
  });

  it('settles when the caller aborts and when the consumer walks away', async () => {
    const slow: Script = async function* (signal) {
      yield { type: 'text_delta', text: 'a' };
      await new Promise((resolve) => signal?.addEventListener('abort', resolve));
    };
    const aborted = new Bench();
    aborted.scripts.set('a', [slow]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const { attempts } = await aborted.run([source('a')], controller.signal);
    // The supplier may have gone on; the customer pays for what it received.
    expect(aborted.settles).toMatchObject([{ reachedProvider: true, usage: null }]);
    expect(attempts).toMatchObject([{ usage: counted }]);
    expect(aborted.failures).toEqual([]);

    const abandoned = new Bench();
    abandoned.scripts.set('a', [slow]);
    const left = abandoned.start([source('a')]);
    for await (const event of left.events) {
      if (event.type === 'text_delta') break;
    }
    abandoned.expectBalanced();
    expect(abandoned.settles).toMatchObject([{ usage: null }]);
    expect(left.attempts).toMatchObject([{ usage: counted }]);
  });

  it('gives capacity back when the caller leaves between reservation and dispatch', async () => {
    for (const step of ['credentials', 'mark'] as const) {
      const bench = new Bench();
      const controller = new AbortController();
      if (step === 'credentials')
        bench.credentials = async (id) => {
          controller.abort();
          return { apiKey: `key-${id}` };
        };
      else
        bench.mark = async () => {
          controller.abort();
          return true;
        };
      const { attempts, events } = await bench.run([source('a')], controller.signal);
      expect([attempts, events, bench.dispatched]).toEqual([[], [], []]);
      if (step === 'credentials') expect(bench.releases).toHaveLength(1);
      else expect(bench.settles).toMatchObject([{ reachedProvider: false }]);
    }
  });

  it('names what was stopped when the reservation may not be used, if that can be read', async () => {
    for (const [again, reason] of [
      [async () => ({ reason: 'pool_closed' as const }), 'pool_closed'],
      [async () => null, 'reservation_expired'],
      [() => Promise.reject(new Error('unreadable')), 'reservation_expired'],
    ] as const) {
      const bench = new Bench();
      let asked = 0;
      bench.recheck = () => ((asked += 1) === 1 ? Promise.resolve(null) : again());
      bench.mark = async () => false;
      const { attempts } = await bench.run([source('a')]);
      expect(bench.refusals).toEqual([reason]);
      expect(bench.dispatched).toEqual([]);
      expect(bench.releases).toEqual(['cap:a:0']);
      expect(attempts).toMatchObject([{ reachedProvider: false }]);
    }
  });

  it('reserves with what the policy keeps back on the account, and goes on when it is refused', async () => {
    const bench = new Bench();
    const keepBack = { units: { unit: 'TOKENS_TOTAL' as const, amount: 3_000n } };
    await bench.run([{ ...source('a'), keepBack }]);
    await bench.run([source('b')]);
    expect(bench.reserves.map((input) => input.keepBack)).toEqual([keepBack, undefined]);
  });

  it('never dispatches on a reservation that is no longer held', async () => {
    const bench = new Bench();
    let first = true;
    bench.mark = async () => {
      const held = !first;
      first = false;
      return held;
    };
    const { attempts } = await bench.run([source('a'), source('b')]);
    expect(bench.accounts()).toEqual(['b']);
    expect(bench.releases).toEqual(['cap:a:0']);
    // The number of the lost reservation is not used again.
    expect(attempts.map((a) => [a.supplyAccountId, a.reachedProvider])).toEqual([
      ['a', false],
      ['b', true],
    ]);
    expect(bench.reserves.map((r) => r.attempt)).toEqual([0, 1]);
  });

  it('releases and moves on when the credential cannot be read', async () => {
    const bench = new Bench();
    bench.credentials = async (id) => {
      if (id === 'a') throw new Error('unknown key');
      return { apiKey: `key-${id}` };
    };
    await bench.run([source('a'), source('b')]);
    expect(bench.releases).toEqual(['cap:a:0']);
    expect(bench.accounts()).toEqual(['b']);
    expect(bench.failures).toEqual([['a', 'INVALID_CONFIGURATION']]);
  });

  it('survives an engine that is down, and still uses the metered route', async () => {
    const bench = new Bench();
    bench.reserve = () => new Error('not implemented');
    const accounts = ['a', 'b', 'c', 'd', 'e'].map((id) => source(id));
    const { events, attempts } = await bench.run([...accounts, route('metered')]);
    expect(textOf(events)).toBe('Hi');
    expect(bench.accounts()).toEqual(['metered']);
    // No attempt without a reservation; the refusals are what an operator sees.
    expect(attempts).toHaveLength(1);
    expect(bench.refusals).toEqual(accounts.map(() => 'capacity'));
  });

  it('uses no capacity source without an engine or without an account', async () => {
    const bench = new Bench();
    const bare = source('a');
    const noAccount = { ...bare, source: { ...bare.source!, accountId: null } };
    for (const run of [bench.start([bare], undefined, null), bench.start([noAccount])]) {
      expect(errorOf(await drain(run.events))).toBe('no_eligible_route');
    }
    expect(bench.dispatched).toEqual([]);
  });

  it('repeats the gate before every attempt', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [fail('TEMPORARY_UPSTREAM')]);
    let checks = 0;
    bench.recheck = async () => ((checks += 1) > 1 ? { reason: 'agreement_inactive' } : null);
    const { events } = await bench.run([source('a'), source('b')]);
    expect(errorOf(events)).toBe('upstream_error');
    expect(bench.accounts()).toEqual(['a']);
    expect(bench.refusals).toContain('agreement_inactive');
  });

  it('leaves metered attempts exactly as they were', async () => {
    const bench = new Bench();
    const { attempts } = await bench.run([route('metered')]);
    expect(bench.calls).toEqual(['call:metered']);
    expect(Object.keys(attempts[0]!).sort()).toEqual([
      'costVersionId',
      'firstByteMs',
      'landedUnitCosts',
      'providerId',
      'reachedProvider',
      'result',
      'routeId',
      'startedAt',
      'totalMs',
      'upstreamModel',
      'usage',
    ]);
    expect(routeStateKey(route('metered'))).toBe('metered');
  });
});

describe('no way around a refusal of the supplier', () => {
  const groupMember = (id: string, groups: string[], agreementId = 'agr_1') => {
    const base = source(id, { quotaGroupIds: groups });
    return { ...base, source: { ...base.source!, agreementId } };
  };
  const routes = () => [
    groupMember('a', ['g1'], 'agr_1'),
    groupMember('same-group', ['g1'], 'agr_2'),
    groupMember('same-agreement', [], 'agr_1'),
    groupMember('other', ['g9'], 'agr_9'),
  ];

  it.each(['POLICY_RESTRICTION', 'AUTHENTICATION'] as const)(
    'after %s only a source outside the group and the agreement is tried',
    async (failureClass) => {
      const bench = new Bench();
      bench.scripts.set('a', [fail(failureClass)]);
      await bench.run(routes());
      expect(bench.accounts()).toEqual(['a', 'other']);
      expect(bench.reserves.map((r) => r.source.accountId)).toEqual(['a', 'other']);
      expect(bench.failures).toEqual([['a', failureClass]]);
    },
  );

  it('after an exhausted group limit no other member is tried', async () => {
    const quotaSignal = { scope: 'group', resetsAt: null } as const;
    const bench = new Bench();
    bench.scripts.set('a', [fail('QUOTA_EXHAUSTED', { quotaSignal })]);
    await bench.run(routes());
    expect(bench.accounts()).toEqual(['a', 'same-agreement']);
    expect(bench.settles[0]).toMatchObject({ failure: 'QUOTA_EXHAUSTED', quotaSignal });

    // Without a recorded group the shared limit is the agreement's.
    const ungrouped = new Bench();
    ungrouped.scripts.set('a', [fail('QUOTA_EXHAUSTED', { quotaSignal })]);
    await ungrouped.run([
      groupMember('a', []),
      groupMember('b', []),
      groupMember('c', [], 'agr_9'),
    ]);
    expect(ungrouped.accounts()).toEqual(['a', 'c']);
  });

  it('after an exhausted account limit another account may serve', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      fail('QUOTA_EXHAUSTED', { quotaSignal: { scope: 'account', resetsAt: null } }),
    ]);
    await bench.run(routes());
    expect(bench.accounts()).toEqual(['a', 'same-group']);
  });

  it('does not reach a refused account through a second pool', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [fail('SUBSCRIPTION_EXPIRED')]);
    const { events } = await bench.run([source('a'), source('a', { pool: { poolId: 'pool_2' } })]);
    expect(bench.accounts()).toEqual(['a']);
    expect(errorOf(events)).toBe('no_eligible_route');
  });

  it('blames neither the source nor its scope for an invalid request', async () => {
    const bench = new Bench();
    bench.scripts.set('a', [
      async function* () {
        yield {
          type: 'error',
          error: new UpstreamError('invalid_request', 'rejected', {
            failover: false,
            answeredStatus: 400,
          }),
        };
      },
    ]);
    const { events } = await bench.run(routes());
    expect(errorOf(events)).toBe('invalid_request');
    expect(bench.failures).toEqual([]);
    expect(bench.settles[0]).not.toHaveProperty('failure');
  });
});

it('a broken report of a failure does not break the request', async () => {
  const bench = new Bench();
  bench.scripts.set('a', [fail('AUTHENTICATION')]);
  const supply: SupplyExecution = {
    ...bench.execution(),
    onFailure: () => Promise.reject(new GatewayError('internal_error', 'down')),
  };
  const run = bench.start([source('a'), route('metered')], undefined, supply);
  expect(textOf(await drain(run.events))).toBe('Hi');
});

it('asks before every call, metered or not, and sends nothing after a refusal', async () => {
  const bench = new Bench();
  bench.scripts.set('a', [fail(null, { failover: true })]);
  bench.scripts.set('metered', [fail(null, { failover: true })]);
  const seen: string[][] = [];
  const execution = executeChat({
    routes: [source('a'), route('metered'), source('b')],
    adapters: new Map<ProviderKind, ProviderAdapter>([['demo', bench.adapter]]),
    request: request(),
    requestId: 'req',
    retry: { backoffMs: 1 },
    state: bench.state,
    supply: bench.execution(),
    beforeDispatch: async () => {
      seen.push(bench.accounts());
      if (seen.length === 3) throw new Error('given up');
    },
  });
  await expect(drain(execution.events)).rejects.toThrow('given up');
  expect(seen).toEqual([[], ['a'], ['a', 'metered']]);
  expect(bench.accounts()).toEqual(['a', 'metered']);
  expect(execution.attempts).toHaveLength(2);
  bench.expectBalanced();
  expect(bench.settles.at(-1)).toMatchObject({ reachedProvider: false, usage: null });
});

it('records no attempt when the caller leaves while it asks', async () => {
  const bench = new Bench();
  const caller = new AbortController();
  const execution = executeChat({
    routes: [route('metered')],
    adapters: new Map<ProviderKind, ProviderAdapter>([['demo', bench.adapter]]),
    request: request(),
    requestId: 'req',
    signal: caller.signal,
    beforeDispatch: async () => caller.abort(),
  });
  expect(await drain(execution.events)).toEqual([]);
  expect([execution.attempts, bench.accounts()]).toEqual([[], []]);
});

describe('use beyond the prepaid amount', () => {
  const rate = { input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 2n };
  const beyond = { split: 'KNOWN' as const, usage, heldCost: 5n };
  /** What the engine answers; `null` = it never does. */
  const settledWith = async (
    answers: { overage?: typeof beyond } | null,
    overflow: { unitCosts: typeof rate; costRateId: string } | null = {
      unitCosts: rate,
      costRateId: 'card',
    },
  ) => {
    const bench = new Bench();
    bench.reserve = () => ({
      ok: true,
      reservationId: 'cap',
      expiresAt: '',
      ...(overflow ? { overflowHeldCost: 7n } : {}),
    });
    const plain = bench.execution();
    const target = { ...source('a'), overflow };
    const execution = bench.start([target], undefined, {
      ...plain,
      capacity: {
        ...plain.capacity,
        settle: async () => {
          if (!answers) throw new Error('no answer');
          return { state: 'SETTLED', usageSource: null, confidence: null, ...answers };
        },
      },
    });
    await drain(execution.events);
    expect(bench.reserves[0]?.overflow).toEqual(overflow ?? undefined);
    return execution.attempts[0];
  };

  it('takes the split of the engine with the metered rate on file', async () => {
    expect((await settledWith({ overage: beyond }))?.overage).toEqual({
      ...beyond,
      unitCosts: rate,
    });
    expect((await settledWith({ overage: beyond }, null))?.overage).toMatchObject({
      unitCosts: null,
    });
    expect(await settledWith({})).not.toHaveProperty('overage');
  });

  it('is unknown until the engine has answered, for whoever reads the attempt meanwhile', async () => {
    const bench = new Bench();
    const plain = bench.execution();
    let during: unknown;
    const execution = bench.start(
      [{ ...source('a'), overflow: { unitCosts: rate, costRateId: 'card' } }],
      undefined,
      {
        ...plain,
        capacity: {
          ...plain.capacity,
          settle: async (input) => {
            during = structuredClone(execution.attempts[0]?.overage);
            return plain.capacity.settle(input);
          },
        },
      },
    );
    await drain(execution.events);
    expect(during).toMatchObject({ split: 'UNKNOWN', unitCosts: rate });
    expect(execution.attempts[0]).not.toHaveProperty('overage');
  });

  it('is unknown, not prepaid, when the engine gave no answer', async () => {
    expect((await settledWith(null))?.overage).toEqual({
      split: 'UNKNOWN',
      usage: null,
      heldCost: 7n,
      unitCosts: rate,
    });
    expect(await settledWith(null, null)).not.toHaveProperty('overage');
  });
});
