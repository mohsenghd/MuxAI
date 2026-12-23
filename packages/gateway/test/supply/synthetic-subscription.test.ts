import type { UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  startSyntheticSupplier,
  syntheticControl,
} from '../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import {
  createSupplyAdapterTemplate,
  createSyntheticSubscriptionAdapter,
  UpstreamError,
} from '../../src/index.ts';
import { drain, request, textOf } from '../helpers.ts';

const TOKEN = 'unit-test-control-token';
let supplier: Awaited<ReturnType<typeof startSyntheticSupplier>>;
let control: ReturnType<typeof syntheticControl>;
const adapter = createSyntheticSubscriptionAdapter({ mode: 'demo' });

beforeAll(async () => {
  supplier = await startSyntheticSupplier({ port: 0, controlToken: TOKEN });
  control = syntheticControl(supplier.url, TOKEN);
});
afterAll(() => supplier.close());
beforeEach(() => control.reset());

const context = (apiKey: string, baseUrl = supplier.url): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl,
  upstreamModel: 'synthetic-chat-small',
  credentials: { apiKey },
  options: {},
  timeoutMs: 5_000,
  requestId: 'req',
});
type AccountSpec = Parameters<typeof control.accounts>[0];
const accountKey = async (spec: AccountSpec): Promise<string> =>
  (await control.accounts(spec))[0]!.apiKey;
const failureOf = async (apiKey: string): Promise<UpstreamError> => {
  const last = (await drain(adapter.chat(request(), context(apiKey)))).at(-1);
  if (last?.type !== 'error') throw new Error('expected an error');
  return last.error as UpstreamError;
};
const minute = (allowance: number) => ({
  key: 'minute requests',
  unit: 'REQUESTS' as const,
  allowance,
  kind: 'FIXED' as const,
  sizeSeconds: 60,
});

describe('synthetic subscription adapter', () => {
  it('does not exist in live mode', () => {
    expect(() => createSyntheticSubscriptionAdapter({ mode: 'live' })).toThrow('demo mode only');
  });

  it('streams with usage, with or without the version in the address', async () => {
    const apiKey = await accountKey({ accounts: [{ id: 'a1' }] });
    for (const baseUrl of [supplier.url, `${supplier.url}/v1`, `${supplier.url}/v1/`]) {
      const events = await drain(adapter.chat(request(), context(apiKey, baseUrl)));
      expect(textOf(events).length).toBeGreaterThan(0);
      expect(events.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
      const usage = events.find((event) => event.type === 'usage');
      expect(usage).toMatchObject({ usage: { source: 'provider', requests: 1 } });
    }
  });

  it('reports no usage in estimated-only mode', async () => {
    const apiKey = await accountKey({ accounts: [{ id: 'a1', estimatedOnly: true }] });
    const events = await drain(adapter.chat(request(), context(apiKey)));
    expect(events.some((event) => event.type === 'usage')).toBe(false);
    expect(events.at(-1)?.type).toBe('finish');
  });

  it('classifies what the supplier refuses', async () => {
    const [a, b] = await control.accounts({ accounts: [{ id: 'a1' }, { id: 'b1' }] });
    const classOf = async (key: string) => adapter.classifyFailure(await failureOf(key));

    expect(await classOf('syn_a1_wrong')).toBe('AUTHENTICATION');
    await control.faults({ accountId: 'a1', policyRestriction: true });
    expect(await classOf(a!.apiKey)).toBe('POLICY_RESTRICTION');
    await control.faults({ accountId: 'a1', serverError: 503 });
    const failure = await failureOf(a!.apiKey);
    expect(failure).toMatchObject({ code: 'upstream_error', failover: true });
    expect(failure.answeredStatus).toBe(503);
    // What the customer would see stays our own status, whatever the supplier answered.
    expect(failure.httpStatus).toBe(502);
    expect(adapter.classifyFailure(failure)).toBe('TEMPORARY_UPSTREAM');
    await control.expire('b1');
    expect(await classOf(b!.apiKey)).toBe('SUBSCRIPTION_EXPIRED');
  });

  it('reads whose quota is exhausted and until when', async () => {
    const own = await accountKey({ accounts: [{ id: 'a1', windows: [minute(1)] }] });
    await drain(adapter.chat(request(), context(own)));
    const failure = await failureOf(own);
    expect(adapter.classifyFailure(failure)).toBe('QUOTA_EXHAUSTED');
    expect(failure.quotaSignal).toEqual({
      scope: 'account',
      resetsAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
      key: 'minute requests',
    });

    const shared = await accountKey({
      groups: [{ id: 'g1', windows: [{ ...minute(0), key: 'shared' }] }],
      accounts: [{ id: 'm1', groupId: 'g1' }],
    });
    expect((await failureOf(shared)).quotaSignal).toMatchObject({ scope: 'group', key: 'shared' });
  });

  it('keeps too many parallel requests apart from an exhausted quota', async () => {
    const apiKey = await accountKey({ accounts: [{ id: 'a1', concurrency: 1 }] });
    await control.faults({ accountId: 'a1', chunkDelayMs: 50 });
    const running = adapter.chat(request(), context(apiKey))[Symbol.asyncIterator]();
    await running.next();
    expect(adapter.classifyFailure(await failureOf(apiKey))).toBe('CAPACITY_UNAVAILABLE');
    await running.return?.();
  });

  it('classifies a silent and an unreachable supplier', async () => {
    const apiKey = await accountKey({ accounts: [{ id: 'a1' }] });
    await control.faults({ accountId: 'a1', latencyMs: { min: 400, max: 400 } });
    const slow = (await drain(adapter.chat(request(), { ...context(apiKey), timeoutMs: 50 }))).at(
      -1,
    );
    expect(slow?.type === 'error' && adapter.classifyFailure(slow.error)).toBe('NETWORK_TIMEOUT');
    const gone = (await drain(adapter.chat(request(), context('k', 'http://127.0.0.1:4119')))).at(
      -1,
    );
    expect(gone).toMatchObject({ type: 'error', error: { reachedProvider: false } });
  });

  it('validates the connection without spending quota', async () => {
    const apiKey = await accountKey({ accounts: [{ id: 'a1', windows: [minute(5)] }] });
    expect(await adapter.validateConnection(context(apiKey))).toEqual({ ok: true });
    expect(await adapter.healthCheck(context(apiKey))).toMatchObject({ ok: true });
    expect(await adapter.validateConnection(context('syn_a1_wrong'))).toMatchObject({
      ok: false,
      failureClass: 'AUTHENTICATION',
    });
    const snapshot = await adapter.quotaSnapshot!(context(apiKey));
    expect(snapshot).toMatchObject({
      supported: true,
      value: {
        source: 'supplier',
        windows: [
          { key: 'minute requests', unit: 'REQUESTS', allowance: 5n, consumed: 0n, shared: false },
        ],
      },
    });
    await control.expire('a1');
    expect(await adapter.validateConnection(context(apiKey))).toMatchObject({
      ok: false,
      failureClass: 'SUBSCRIPTION_EXPIRED',
    });
  });

  it('says that a switched-off usage report is not supported', async () => {
    const apiKey = await accountKey({ accounts: [{ id: 'a1', usageReport: false }] });
    expect(await adapter.quotaSnapshot!(context(apiKey))).toEqual({
      supported: false,
      reason: 'usage_report_unavailable',
    });
  });
});

it('the template sends nothing and claims nothing', async () => {
  const template = createSupplyAdapterTemplate('openai_compatible');
  expect(Object.values(template.capabilities())).toEqual([false, false, false, false]);
  expect(template.quotaSnapshot).toBeUndefined();
  const [event] = await drain(template.chat(request(), context('k')));
  expect(event).toMatchObject({ type: 'error', error: { reachedProvider: false } });
  expect(await template.validateConnection(context('k'))).toMatchObject({ ok: false });
});
