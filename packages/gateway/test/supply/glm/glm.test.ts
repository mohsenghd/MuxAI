// Z.ai's wire format on both of its ways: the metered provider kind and the bundle profile, against
// a local mock. No request has gone to Z.ai.
import { readFileSync } from 'node:fs';
import type {
  CanonicalStreamEvent,
  ProviderAdapter,
  SupplierProfile,
  UpstreamContext,
} from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createContractedSupplierAdapter,
  createMeteredVendorAdapter,
  PROVIDER_MATRIX,
  UpstreamError,
} from '../../../src/index.ts';
import { GLM_PROFILES } from '../../../src/supply/profiles/glm.ts';
import { drain, request, textOf } from '../../helpers.ts';
import { chunk, DONE, startMockUpstream } from '../../mock-upstream.ts';
import type { MockUpstream } from '../../mock-upstream.ts';

const KEY = 'fake-key-not-a-secret';
const completion = JSON.parse(
  readFileSync(new URL('./fixtures/completion.json', import.meta.url), 'utf8'),
) as { usage: Record<string, unknown> };
const BUNDLE = GLM_PROFILES.find(({ id }) => id === 'zai-api-bundle')!;

let upstream: MockUpstream;
let profiles: SupplierProfile[];
beforeAll(async () => {
  upstream = await startMockUpstream();
  // The registry's profile, at the address of the mock.
  profiles = [
    {
      ...BUNDLE,
      channel: 'OFFICIAL_API',
      regions: [{ id: 'mock', label: 'mock', baseUrls: [upstream.baseUrl] }],
    },
  ];
});
afterAll(() => upstream.close());

const base = (timeoutMs: number, options: Record<string, unknown>): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl: upstream.baseUrl,
  upstreamModel: 'glm-5.4',
  credentials: { apiKey: KEY },
  options,
  timeoutMs,
  requestId: 'req',
});
const WAYS: [string, () => { adapter: ProviderAdapter; options: Record<string, unknown> }][] = [
  [
    'metered',
    () => ({
      adapter: createMeteredVendorAdapter({ mode: 'demo', kind: 'zai' }),
      options: PROVIDER_MATRIX.zai.options,
    }),
  ],
  [
    'bundle',
    () => ({
      adapter: createContractedSupplierAdapter({ mode: 'demo', profiles }),
      options: { profileId: BUNDLE.id, profileVersion: 1, region: 'mock' },
    }),
  ],
];

describe.each(WAYS)('GLM, %s', (_, way) => {
  const chat = (timeoutMs = 2_000, req = request()) => {
    const { adapter, options } = way();
    return drain(adapter.chat(req, base(timeoutMs, options)));
  };
  const failure = (events: CanonicalStreamEvent[]): UpstreamError => {
    const last = events.at(-1);
    if (last?.type !== 'error' || !(last.error instanceof UpstreamError))
      throw new Error('no error');
    return last.error;
  };
  const usage = {
    inputTokens: 60,
    cachedInputTokens: 40,
    cacheWriteTokens: 0,
    outputTokens: 20,
    source: 'provider',
  };

  it('reads a plain answer and sends the key as a bearer token', async () => {
    upstream.enqueue({ json: completion });
    const events = await chat();
    expect(textOf(events)).toBe('Hello');
    expect(events.find((event) => event.type === 'usage')).toMatchObject({ usage });
    expect(upstream.requests.at(-1)).toMatchObject({
      path: '/v1/chat/completions',
      headers: { authorization: `Bearer ${KEY}` },
      body: { model: 'glm-5.4', stream: true },
    });
  });

  it('reads the usage of a stream, which arrives unasked in the last chunk', async () => {
    const last = { ...(chunk({}, 'stop') as { data: object }) };
    upstream.enqueue({
      steps: [
        chunk({ reasoning_content: 'Think' }),
        chunk({ content: 'Hello' }),
        withUsage(last),
        DONE,
      ],
    });
    const events = await chat();
    expect(textOf(events)).toBe('Hello');
    expect(events.find((event) => event.type === 'usage')).toMatchObject({ usage });
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
    expect(upstream.requests.at(-1)!.body).not.toHaveProperty('stream_options');
  });

  it('keeps back what Z.ai does not document', async () => {
    upstream.enqueue({ steps: [chunk({}, 'stop')] });
    await chat(
      2_000,
      request('Hi', { seed: 1, frequencyPenalty: 1, presencePenalty: 1, temperature: 0.5 }),
    );
    expect(Object.keys(upstream.requests.at(-1)!.body).sort()).toEqual([
      'messages',
      'model',
      'stream',
      'temperature',
    ]);
    const before = upstream.requests.length;
    const tools = [{ name: 't', parameters: { type: 'object' } }];
    for (const extra of [
      { tools, toolChoice: 'required' as const },
      { stop: ['a', 'b'] },
      { responseFormat: { type: 'json_schema' as const, schema: { type: 'object' } } },
    ]) {
      const error = failure(await chat(2_000, request('Hi', extra)));
      expect(error).toMatchObject({ code: 'capability_unsupported', reachedProvider: false });
    }
    expect(upstream.requests).toHaveLength(before);
  });

  it.each([
    [401, '1000', 'AUTHENTICATION', 'error'],
    [429, '1113', 'QUOTA_EXHAUSTED', 'rate_limited'],
    [429, '1302', 'CAPACITY_UNAVAILABLE', 'rate_limited'],
    [429, '1305', 'TEMPORARY_UPSTREAM', 'error'],
    [429, '1308', 'CAPACITY_UNAVAILABLE', 'rate_limited'],
    [429, '1309', 'CAPACITY_UNAVAILABLE', 'rate_limited'],
    [429, '1313', 'POLICY_RESTRICTION', 'error'],
    [403, '1220', 'POLICY_RESTRICTION', 'error'],
    [400, '1211', 'UNSUPPORTED_MODEL', 'error'],
  ])('reads %i with code %s as %s', async (status, code, failureClass, attemptResult) => {
    upstream.enqueue({ status, json: { error: { code, message: `about ${KEY}` } } });
    const error = failure(await chat());
    expect(error).toMatchObject({ failureClass, attemptResult, failover: true });
    expect(error.detail).toBe(`HTTP ${status} ${code}`);
    expect(JSON.stringify([error.message, error.detail])).not.toContain(KEY);
  });

  it('leaves a refused request with the customer', async () => {
    upstream.enqueue({ status: 400, json: { code: 1210, message: 'x' } });
    expect(failure(await chat())).toMatchObject({ code: 'invalid_request', failover: false });
  });

  it('reports a timeout, a malformed body and a stream that ends early', async () => {
    upstream.enqueue({ steps: [{ hang: true }] });
    expect(failure(await chat(100)).code).toBe('upstream_timeout');
    upstream.enqueue({ json: { something: 'else' } });
    expect(failure(await chat()).code).toBe('upstream_error');
    upstream.enqueue({ steps: [chunk({ content: 'Hel' })] });
    expect(failure(await chat()).code).toBe('upstream_error');
    upstream.enqueue({ steps: [chunk({ content: 'Hel' }, 'network_error'), DONE] });
    expect((await chat()).at(-1)).toEqual({ type: 'finish', reason: 'error' });
  });
});

const withUsage = (last: { data: object }) =>
  ({ ...last, data: { ...last.data, usage: completion.usage } }) as ReturnType<typeof chunk>;

it('says what the bundle does not document', async () => {
  const adapter = createContractedSupplierAdapter({ mode: 'demo', profiles });
  const ctx = base(1_000, { profileId: BUNDLE.id, profileVersion: 1, region: 'mock' });
  const before = upstream.requests.length;
  expect(adapter.capabilitiesFor(ctx)).toEqual({
    quotaReport: false,
    accountInfo: false,
    usageInResponse: true,
    nonBillableHealthCheck: false,
    balanceReport: false,
    streaming: true,
    overage: 'AUTOMATIC_METERED',
    supplierHardStopAvailable: false,
  });
  expect(await adapter.checkConnection(ctx)).toMatchObject({
    ok: false,
    status: 'VERIFICATION_PENDING',
  });
  expect(await adapter.quotaSnapshot(ctx)).toEqual({
    supported: false,
    reason: 'not_documented_by_supplier',
  });
  expect(await adapter.balanceSnapshot(ctx)).toEqual({
    supported: false,
    reason: 'not_documented_by_supplier',
  });
  expect(upstream.requests).toHaveLength(before);
});
