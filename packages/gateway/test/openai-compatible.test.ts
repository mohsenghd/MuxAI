import type { CanonicalStreamEvent, UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createOpenAiCompatibleAdapter,
  normalizeOpenAiUsage,
  UpstreamError,
} from '../src/index.ts';
import { drain, request, textOf } from './helpers.ts';
import { chunk, DONE, startMockUpstream, usageChunk } from './mock-upstream.ts';
import type { MockUpstream } from './mock-upstream.ts';

const adapter = createOpenAiCompatibleAdapter({ mode: 'demo' });
let upstream: MockUpstream;
beforeAll(async () => {
  upstream = await startMockUpstream();
});
afterAll(() => upstream.close());

function ctx(extra: Partial<UpstreamContext> = {}): UpstreamContext {
  return {
    providerId: 'p',
    routeId: 'r',
    baseUrl: upstream.baseUrl,
    upstreamModel: 'upstream-model',
    credentials: { apiKey: 'sk-secret' },
    options: {},
    timeoutMs: 2_000,
    requestId: 'req',
    ...extra,
  };
}
function errorOf(events: CanonicalStreamEvent[]): UpstreamError {
  const last = events.at(-1);
  if (last?.type !== 'error' || !(last.error instanceof UpstreamError))
    throw new Error('expected an UpstreamError');
  return last.error;
}

describe('usage normalization', () => {
  it('separates cache reads, cache writes and reasoning without double counting', () => {
    // Token relationship documented at developers.openai.com/api/docs/guides/prompt-caching/
    const usage = normalizeOpenAiUsage({
      prompt_tokens: 12_000,
      completion_tokens: 500,
      total_tokens: 12_500,
      prompt_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 7_000 },
      completion_tokens_details: { reasoning_tokens: 300 },
    });
    expect(usage).toMatchObject({
      inputTokens: 1_000,
      cachedInputTokens: 4_000,
      cacheWriteTokens: 7_000,
      outputTokens: 500,
      reasoningTokens: 300,
      source: 'provider',
    });
  });

  it('works without details and clamps inconsistent ones', () => {
    expect(normalizeOpenAiUsage({ prompt_tokens: 9, completion_tokens: 2 })).toMatchObject({
      inputTokens: 9,
      cachedInputTokens: 0,
    });
    expect(
      normalizeOpenAiUsage({
        prompt_tokens: 9,
        completion_tokens: 2,
        prompt_tokens_details: { cached_tokens: 20 },
        completion_tokens_details: { reasoning_tokens: 9 },
      }),
    ).toMatchObject({ inputTokens: 0, cachedInputTokens: 9, outputTokens: 2, reasoningTokens: 2 });
  });

  it.each([
    null,
    undefined,
    {},
    { prompt_tokens: -1, completion_tokens: 1 },
    { prompt_tokens: 0, completion_tokens: 0 },
  ])('treats %j as not reported', (raw) => expect(normalizeOpenAiUsage(raw)).toBeNull());
});

describe('transport', () => {
  it('sends the upstream model and credentials and parses the stream', async () => {
    upstream.enqueue({
      steps: [
        chunk({ role: 'assistant', content: '' }),
        chunk({ content: 'سلام ' }),
        { waitMs: 5 },
        chunk({ content: 'world' }),
        chunk({}, 'stop'),
        usageChunk({ prompt_tokens: 10, completion_tokens: 2 }),
        DONE,
      ],
    });
    const events = await drain(
      adapter.chat(request('hi', { maxOutputTokens: 9, stop: ['x'], temperature: 0 }), ctx()),
    );
    expect(textOf(events)).toBe('سلام world');
    expect(events.slice(-2)).toMatchObject([
      { type: 'finish', reason: 'stop' },
      { type: 'usage', usage: { inputTokens: 10 } },
    ]);
    const sent = upstream.requests.at(-1);
    expect(sent?.path).toBe('/v1/chat/completions');
    expect(sent?.headers.authorization).toBe('Bearer sk-secret');
    expect(sent?.body).toEqual({
      model: 'upstream-model',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 9,
      stop: ['x'],
      temperature: 0,
    });
  });

  it('round-trips tool calls and tool results', async () => {
    upstream.enqueue({
      steps: [
        chunk({
          tool_calls: [
            { index: 0, id: 'call_9', type: 'function', function: { name: 'f', arguments: '' } },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] }),
        chunk({}, 'tool_calls'),
        DONE,
      ],
    });
    const events = await drain(
      adapter.chat(
        request('', {
          messages: [
            { role: 'user', content: 'q' },
            {
              role: 'assistant',
              content: [{ type: 'tool_call', id: 'c1', name: 'f', arguments: '{}' }],
            },
            { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'ok' }] },
          ],
          tools: [{ name: 'f', parameters: { type: 'object' } }],
          toolChoice: { name: 'f' },
        }),
        ctx(),
      ),
    );
    expect(events).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'call_9', name: 'f', argumentsDelta: '' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"a":1}' },
      { type: 'finish', reason: 'tool_calls' },
    ]);
    expect(upstream.requests.at(-1)?.body).toMatchObject({
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      ],
      tool_choice: { type: 'function', function: { name: 'f' } },
    });
  });

  it('accepts a server that ignores streaming', async () => {
    upstream.enqueue({
      json: {
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'all at once' },
            finish_reason: 'length',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 3 },
      },
    });
    const events = await drain(adapter.chat(request(), ctx()));
    expect(textOf(events)).toBe('all at once');
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'length' });
  });

  it('reports a cut stream as an error', async () => {
    upstream.enqueue({ steps: [chunk({ content: 'par' }), { destroy: true }] });
    const events = await drain(adapter.chat(request(), ctx()));
    expect(textOf(events)).toBe('par');
    expect(errorOf(events)).toMatchObject({ code: 'upstream_error', reachedProvider: true });
  });

  it('reports a stream that ends politely but without a finish reason', async () => {
    upstream.enqueue({ steps: [chunk({ content: 'par' })] });
    expect(errorOf(await drain(adapter.chat(request(), ctx()))).code).toBe('upstream_error');
  });

  it('classifies 429 and passes the retry hint', async () => {
    upstream.enqueue({
      status: 429,
      headers: { 'retry-after': '7' },
      json: { error: { message: 'm', code: 'slow_down' } },
    });
    expect(errorOf(await drain(adapter.chat(request(), ctx())))).toMatchObject({
      attemptResult: 'rate_limited',
      failover: true,
      details: { retryAfterSeconds: 7 },
      detail: 'HTTP 429 slow_down',
    });
  });

  it('never repeats upstream error text', async () => {
    upstream.enqueue({
      status: 401,
      json: {
        error: { message: 'Incorrect API key provided: sk-secret', code: 'key sk-secret bad' },
      },
    });
    const error = errorOf(await drain(adapter.chat(request(), ctx())));
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain('sk-secret');
    expect(error.failover).toBe(true);
  });

  it('does not fail over when the provider rejects the request itself', async () => {
    upstream.enqueue({ status: 400, json: { error: { code: 'context_length_exceeded' } } });
    expect(errorOf(await drain(adapter.chat(request(), ctx())))).toMatchObject({
      code: 'invalid_request',
      failover: false,
      detail: 'HTTP 400 context_length_exceeded',
    });
  });

  it('does not follow redirects', async () => {
    const before = upstream.requests.length;
    upstream.enqueue({
      status: 307,
      headers: { location: `${upstream.baseUrl}/elsewhere` },
      json: {},
    });
    expect(errorOf(await drain(adapter.chat(request(), ctx()))).detail).toBe('HTTP 307');
    expect(upstream.requests.length).toBe(before + 1);
  });

  it('times out', async () => {
    upstream.enqueue({ steps: [{ hang: true }] });
    expect(errorOf(await drain(adapter.chat(request(), ctx({ timeoutMs: 100 }))))).toMatchObject({
      code: 'upstream_timeout',
      attemptResult: 'timeout',
      reachedProvider: true,
    });
  });

  it('propagates an abort to the upstream connection', async () => {
    upstream.enqueue({ steps: [chunk({ content: 'a' }), { hang: true }] });
    const controller = new AbortController();
    const seen: string[] = [];
    for await (const event of adapter.chat(request(), ctx({ signal: controller.signal }))) {
      seen.push(event.type);
      controller.abort();
    }
    expect(seen).toEqual(['text_delta', 'error']);
    await upstream.requests.at(-1)?.clientAborted;
  });

  it('knows when nothing was sent: refused connection, missing key, forbidden destination', async () => {
    // Nobody listens on this loopback address. The port is one that our own server keeps on
    // 127.0.0.1, so no server of another test file can be given it meanwhile.
    const nowhere = createOpenAiCompatibleAdapter({
      mode: 'demo',
      lookup: async () => ['127.0.0.2'],
    });
    const baseUrl = upstream.baseUrl.replace('127.0.0.1', 'localhost');
    const refused = errorOf(
      await drain(nowhere.chat(request(), ctx({ baseUrl, timeoutMs: 10_000 }))),
    );
    expect(refused).toMatchObject({ reachedProvider: false, failover: true });

    const missing = errorOf(await drain(adapter.chat(request(), ctx({ credentials: {} }))));
    expect(missing).toMatchObject({ code: 'provider_not_configured', reachedProvider: false });

    const live = createOpenAiCompatibleAdapter({ mode: 'live' });
    const before = upstream.requests.length;
    expect(errorOf(await drain(live.chat(request(), ctx())))).toMatchObject({
      reachedProvider: false,
    });
    expect(upstream.requests.length).toBe(before);
  });

  it('forwards optional parameters except those the server does not support', async () => {
    const req = request('x', {
      seed: 3,
      frequencyPenalty: 0,
      presencePenalty: 1,
      parallelToolCalls: false,
      reasoningEffort: 'high',
    });
    const send = async (options: Record<string, unknown>) => {
      upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
      await drain(adapter.chat(req, ctx({ options })));
      return upstream.requests.at(-1)?.body;
    };
    const full = await send({});
    expect(full).toMatchObject({
      seed: 3,
      frequency_penalty: 0,
      presence_penalty: 1,
      reasoning_effort: 'high',
    });
    // Without tools the parameter is an error at some servers.
    expect(full).not.toHaveProperty('parallel_tool_calls');
    const reduced = await send({ omitParameters: ['seed', 'reasoning_effort'] });
    expect(reduced).toMatchObject({ presence_penalty: 1 });
    expect(reduced).not.toHaveProperty('seed');
    expect(reduced).not.toHaveProperty('reasoning_effort');
  });

  it('checks health through GET /models', async () => {
    upstream.enqueue({ json: { object: 'list', data: [] } });
    expect(await adapter.healthCheck(ctx())).toMatchObject({ ok: true });
    expect(upstream.requests.at(-1)).toMatchObject({ method: 'GET', path: '/v1/models' });
    upstream.enqueue({ status: 401, json: {} });
    expect(await adapter.healthCheck(ctx())).toMatchObject({ ok: false, detail: 'HTTP 401' });
  });
});
