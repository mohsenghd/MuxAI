// What the metered presets of DeepSeek, Qwen and Kimi got with Phase 3, against a local mock.
import type { UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createMeteredVendorAdapter,
  createOpenAiCompatibleAdapter,
  ignoredByRoute,
  normalizeOpenAiUsage,
  PROVIDER_MATRIX,
} from '../../src/index.ts';
import { drain, request } from '../helpers.ts';
import { chunk, startMockUpstream } from '../mock-upstream.ts';
import type { MockUpstream } from '../mock-upstream.ts';

let upstream: MockUpstream;
beforeAll(async () => {
  upstream = await startMockUpstream();
});
afterAll(() => upstream.close());

const context = (kind: 'moonshot' | 'deepseek'): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl: upstream.baseUrl,
  upstreamModel: 'model',
  credentials: { apiKey: 'fake-key-not-a-secret' },
  options: PROVIDER_MATRIX[kind].options,
  timeoutMs: 2_000,
  requestId: 'req',
});

it('sends Kimi what its reference takes and reports the rest', async () => {
  const adapter = createMeteredVendorAdapter({ mode: 'demo', kind: 'moonshot' });
  const req = request('Hi', { temperature: 0.5, topP: 0.5, seed: 1, maxOutputTokens: 9 });
  upstream.enqueue({ steps: [chunk({}, 'stop')] });
  await drain(adapter.chat(req, context('moonshot')));
  expect(upstream.requests.at(-1)!.body).toEqual({
    model: 'model',
    messages: [{ role: 'user', content: 'Hi' }],
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 9,
  });
  const { options } = PROVIDER_MATRIX.moonshot;
  expect(ignoredByRoute(req, { providerKind: 'moonshot', options })).toEqual([
    'temperature',
    'top_p',
    'seed',
  ]);
});

it('does not take an empty Kimi account for a rate limit', async () => {
  const adapter = createMeteredVendorAdapter({ mode: 'demo', kind: 'moonshot' });
  upstream.enqueue({ status: 429, json: { error: { type: 'exceeded_current_quota_error' } } });
  expect((await drain(adapter.chat(request(), context('moonshot')))).at(-1)).toMatchObject({
    error: { failureClass: 'QUOTA_EXHAUSTED' },
  });
});

it('refuses a forced tool choice for DeepSeek unsent, and forwards the others', async () => {
  const adapter = createOpenAiCompatibleAdapter({ mode: 'demo', kind: 'deepseek' });
  const tools = [{ name: 't', parameters: { type: 'object' } }];
  const send = (toolChoice: 'auto' | 'none' | 'required' | { name: string }) =>
    drain(adapter.chat(request('Hi', { tools, toolChoice }), context('deepseek')));
  const before = upstream.requests.length;
  for (const forced of ['required', { name: 't' }] as const)
    expect(await send(forced)).toMatchObject([{ error: { code: 'capability_unsupported' } }]);
  expect(upstream.requests).toHaveLength(before);
  for (const free of ['auto', 'none'] as const) {
    upstream.enqueue({ steps: [chunk({}, 'stop')] });
    await send(free);
    expect(upstream.requests.at(-1)!.body.tool_choice).toBe(free);
  }
});

it('counts the cache creation of Qwen once, under either name', () => {
  const usage = (details: object) =>
    normalizeOpenAiUsage({
      prompt_tokens: 100,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 10, ...details },
    });
  const expected = { inputTokens: 60, cachedInputTokens: 10, cacheWriteTokens: 30 };
  expect(usage({ cache_creation_input_tokens: 30 })).toMatchObject(expected);
  expect(usage({ cache_creation_input_tokens: 30, cache_write_tokens: 30 })).toMatchObject(
    expected,
  );
});
