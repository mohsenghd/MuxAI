// Claude, Gemini and OpenAI media adapters against a local mock. The payloads follow the samples in the
// vendors' documentation (sources in the adapter files); no real provider has been called.
import type { CanonicalChatRequest, ProviderAdapter, UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAnthropicAdapter,
  createGeminiAdapter,
  createOpenAiCompatibleAdapter,
  ignoredByRoute,
  normalizeAnthropicUsage,
  normalizeGeminiUsage,
  normalizeOpenAiUsage,
  PROVIDER_MATRIX,
} from '../src/index.ts';
import { drain, request, textOf } from './helpers.ts';
import { chunk, startMockUpstream } from './mock-upstream.ts';
import type { MockStep, MockUpstream } from './mock-upstream.ts';

let upstream: MockUpstream;
beforeAll(async () => {
  upstream = await startMockUpstream();
});
afterAll(() => upstream.close());

const ctx = (extra: Partial<UpstreamContext> = {}): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl: upstream.baseUrl.replace('/v1', ''),
  upstreamModel: 'upstream-model',
  credentials: { apiKey: 'secret-key' },
  options: {},
  timeoutMs: 2_000,
  requestId: 'req',
  ...extra,
});
const send = async (
  adapter: ProviderAdapter,
  steps: MockStep[],
  req: CanonicalChatRequest = request(),
  extra: Partial<UpstreamContext> = {},
) => {
  upstream.enqueue({ steps });
  const events = await drain(adapter.chat(req, ctx(extra)));
  return { events, sent: upstream.requests.at(-1)! };
};
const failure = async (adapter: ProviderAdapter, status: number, json: unknown) => {
  upstream.enqueue({ status, json });
  const last = (await drain(adapter.chat(request(), ctx()))).at(-1);
  return last?.type === 'error' ? last.error : null;
};

/** A tool conversation with two parallel calls. */
const conversation: Partial<CanonicalChatRequest> = {
  messages: [
    { role: 'system', content: 'Be brief.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Look' },
        { type: 'image', base64: 'QUJD', mediaType: 'image/png' },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'a', name: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'tool_call', id: 'b', name: 'time', arguments: '' },
      ],
    },
    { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'a', content: '18' }] },
    {
      role: 'tool',
      content: [{ type: 'tool_result', toolCallId: 'b', content: 'down', isError: true }],
    },
  ],
  tools: [{ name: 'weather', parameters: { type: 'object' } }],
};

describe('Claude Messages adapter', () => {
  const adapter = createAnthropicAdapter({ mode: 'demo' });
  const named = (type: string, data: object = {}): MockStep => ({
    raw: `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
  });
  const start = named('message_start', {
    message: {
      usage: { input_tokens: 25, cache_read_input_tokens: 100, output_tokens: 1 },
    },
  });

  it('streams text, thinking and a tool call, and reads the cumulative usage', async () => {
    const { events, sent } = await send(adapter, [
      start,
      named('ping'),
      named('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
      named('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } }),
      named('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'x' },
      }),
      named('content_block_stop', { index: 0 }),
      named('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
      named('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Hello' } }),
      named('content_block_stop', { index: 1 }),
      named('content_block_start', {
        index: 2,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'weather', input: {} },
      }),
      named('content_block_delta', {
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"}' },
      }),
      named('content_block_stop', { index: 2 }),
      named('content_block_start', {
        index: 3,
        content_block: { type: 'tool_use', id: 'toolu_2', name: 'time', input: {} },
      }),
      named('content_block_stop', { index: 3 }),
      named('message_delta', {
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 15, output_tokens_details: { thinking_tokens: 4 } },
      }),
      named('message_stop'),
    ]);
    expect(events).toEqual([
      { type: 'reasoning_delta', text: 'hm' },
      { type: 'text_delta', text: 'Hello' },
      { type: 'tool_call_delta', index: 0, id: 'toolu_1', name: 'weather' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"city":"Paris"}' },
      { type: 'tool_call_delta', index: 1, id: 'toolu_2', name: 'time' },
      { type: 'tool_call_delta', index: 1, argumentsDelta: '{}' },
      { type: 'finish', reason: 'tool_calls' },
      {
        type: 'usage',
        usage: expect.objectContaining({
          inputTokens: 25,
          cachedInputTokens: 100,
          outputTokens: 15,
          reasoningTokens: 4,
          source: 'provider',
        }),
      },
    ]);
    expect(sent.path).toBe('/v1/messages');
    expect(sent.headers).toMatchObject({
      'x-api-key': 'secret-key',
      'anthropic-version': '2026-10-21',
    });
  });

  it('translates a tool conversation', async () => {
    const { sent } = await send(
      adapter,
      [],
      request('', {
        ...conversation,
        toolChoice: 'required',
        parallelToolCalls: false,
        maxOutputTokens: 50,
        reasoningEffort: 'high',
        responseFormat: { type: 'json_schema', schema: { type: 'object' } },
      }),
    );
    expect(sent.body).toEqual({
      model: 'upstream-model',
      max_tokens: 50,
      stream: true,
      system: 'Be brief.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'a', name: 'weather', input: { city: 'Paris' } },
            { type: 'tool_use', id: 'b', name: 'time', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'a', content: '18' },
            { type: 'tool_result', tool_use_id: 'b', content: 'down', is_error: true },
          ],
        },
      ],
      tools: [{ name: 'weather', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any', disable_parallel_tool_use: true },
      output_config: {
        format: { type: 'json_schema', schema: { type: 'object' } },
        effort: 'high',
      },
    });
  });

  it('sends sampling parameters only to the API version that takes them, and reports them', async () => {
    const req = request('Hi', { temperature: 1.5, topP: 0.5, seed: 1, reasoningEffort: 'none' });
    const old = { anthropicVersion: '2023-06-01' };
    expect((await send(adapter, [], req)).sent.body).not.toHaveProperty('temperature');
    expect((await send(adapter, [], req, { options: old })).sent.body).toMatchObject({
      temperature: 1,
      top_p: 0.5,
    });
    const route = (options: Record<string, unknown>) =>
      ignoredByRoute(req, { providerKind: 'anthropic', options });
    expect(route({})).toEqual(['temperature', 'top_p', 'seed', 'reasoning_effort']);
    expect(route(old)).toEqual(['seed', 'reasoning_effort']);
  });

  it('turns failures into errors that carry no upstream text', async () => {
    const overloaded = await failure(adapter, 529, {
      type: 'error',
      error: { type: 'overloaded_error', message: 'secret detail' },
    });
    expect(overloaded).toMatchObject({
      code: 'upstream_error',
      failover: true,
      detail: 'HTTP 529 overloaded_error',
    });
    expect(JSON.stringify([overloaded, overloaded?.message])).not.toContain('secret');

    const inside = await send(adapter, [
      start,
      named('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hel' } }),
      named('error', { error: { type: 'overloaded_error', message: 'x' } }),
    ]);
    expect(textOf(inside.events)).toBe('Hel');
    expect(inside.events.at(-1)).toMatchObject({
      type: 'error',
      error: { detail: 'error inside stream overloaded_error' },
    });
    expect((await send(adapter, [start])).events).toMatchObject([
      { type: 'error', error: { code: 'upstream_error' } },
    ]);
  });

  it('normalizes usage without overlap', () => {
    expect(
      normalizeAnthropicUsage({
        input_tokens: 10,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 30,
        output_tokens: 40,
      }),
    ).toMatchObject({
      inputTokens: 10,
      cachedInputTokens: 20,
      cacheWriteTokens: 30,
      outputTokens: 40,
    });
    expect(normalizeAnthropicUsage({ output_tokens: 1 })).toBeNull();
  });
});

describe('Gemini adapter', () => {
  const adapter = createGeminiAdapter({ mode: 'demo' });
  const part = (parts: object[], extra: object = {}): MockStep => ({
    data: { candidates: [{ content: { role: 'model', parts }, index: 0, ...extra }] },
  });
  // From the streamGenerateContent sample.
  const usageMetadata = {
    candidatesTokenCount: 62,
    promptTokenCount: 8,
    promptTokensDetails: [{ modality: 'TEXT', tokenCount: 8 }],
    thoughtsTokenCount: 398,
    totalTokenCount: 468,
  };

  it('streams text, thoughts and function calls', async () => {
    const { events, sent } = await send(adapter, [
      part([{ text: 'plan', thought: true }, { text: 'Hello' }]),
      part([{ functionCall: { name: 'weather', args: { city: 'Paris' } }, thoughtSignature: 's' }]),
      {
        data: {
          candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }],
          usageMetadata,
        },
      },
    ]);
    expect(events).toEqual([
      { type: 'reasoning_delta', text: 'plan' },
      { type: 'text_delta', text: 'Hello' },
      {
        type: 'tool_call_delta',
        index: 0,
        id: 'call_req_0',
        name: 'weather',
        argumentsDelta: '{"city":"Paris"}',
      },
      { type: 'finish', reason: 'tool_calls' },
      {
        type: 'usage',
        usage: expect.objectContaining({
          inputTokens: 8,
          outputTokens: 460,
          reasoningTokens: 398,
        }),
      },
    ]);
    expect(sent.path).toBe('/models/upstream-model:streamGenerateContent?alt=sse');
    expect(sent.headers['x-goog-api-key']).toBe('secret-key');
  });

  it('translates a tool conversation', async () => {
    const { sent } = await send(
      adapter,
      [],
      request('', {
        ...conversation,
        toolChoice: { name: 'weather' },
        reasoningEffort: 'low',
        responseFormat: { type: 'json_schema', schema: { type: 'object' } },
        maxOutputTokens: 9,
      }),
    );
    expect(sent.body).toEqual({
      systemInstruction: { parts: [{ text: 'Be brief.' }] },
      contents: [
        {
          role: 'user',
          parts: [{ text: 'Look' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }],
        },
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'weather', args: { city: 'Paris' } },
              thoughtSignature: 'skip_thought_signature_validator',
            },
            { functionCall: { name: 'time', args: {} } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'weather', response: { result: '18' } } },
            { functionResponse: { name: 'time', response: { error: 'down' } } },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'weather',
              description: 'weather',
              parametersJsonSchema: { type: 'object' },
            },
          ],
        },
      ],
      toolConfig: {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['weather'] },
      },
      generationConfig: {
        maxOutputTokens: 9,
        thinkingConfig: { thinkingLevel: 'LOW' },
        responseMimeType: 'application/json',
        responseJsonSchema: { type: 'object' },
      },
    });
  });

  it('maps blocks, truncation and failures', async () => {
    const reason = async (finishReason: string) =>
      (await send(adapter, [part([{ text: 'x' }], { finishReason })])).events.at(-1);
    expect(await reason('MAX_TOKENS')).toEqual({ type: 'finish', reason: 'length' });
    expect(await reason('SAFETY')).toEqual({ type: 'finish', reason: 'content_filter' });
    expect(await reason('MALFORMED_FUNCTION_CALL')).toMatchObject({
      type: 'error',
      error: { detail: 'finish reason MALFORMED_FUNCTION_CALL' },
    });
    const blocked = await send(adapter, [
      {
        data: { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 8 } },
      },
    ]);
    expect(blocked.events).toMatchObject([
      { type: 'finish', reason: 'content_filter' },
      { type: 'usage', usage: { inputTokens: 8, outputTokens: 0 } },
    ]);
    expect(
      await failure(adapter, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }),
    ).toMatchObject({ attemptResult: 'rate_limited', detail: 'HTTP 429 RESOURCE_EXHAUSTED' });
    expect(
      await failure(adapter, 503, [{ error: { code: 503, status: 'UNAVAILABLE' } }]),
    ).toMatchObject({ failover: true, detail: 'HTTP 503 UNAVAILABLE' });
  });

  it('refuses an image URL before calling the provider, leaving other routes a chance', async () => {
    const before = upstream.requests.length;
    const events = await drain(
      adapter.chat(
        request('', {
          messages: [
            { role: 'user', content: [{ type: 'image', url: 'https://example.test/a.png' }] },
          ],
        }),
        ctx(),
      ),
    );
    expect(events).toMatchObject([
      {
        type: 'error',
        error: { code: 'capability_unsupported', reachedProvider: false, failover: true },
      },
    ]);
    expect(upstream.requests).toHaveLength(before);
  });

  it('normalizes usage without overlap', () => {
    expect(
      normalizeGeminiUsage({
        promptTokenCount: 100,
        cachedContentTokenCount: 60,
        toolUsePromptTokenCount: 5,
        candidatesTokenCount: 7,
        thoughtsTokenCount: 3,
      }),
    ).toMatchObject({
      inputTokens: 45,
      cachedInputTokens: 60,
      outputTokens: 10,
      reasoningTokens: 3,
    });
    expect(normalizeGeminiUsage({ candidatesTokenCount: 1 })).toBeNull();
  });
});

describe('differences between OpenAI-compatible vendors', () => {
  it('adds reasoning that a vendor reports beside the completion', () => {
    // xAI: 32 + 9 + 94 = 135
    expect(
      normalizeOpenAiUsage({
        prompt_tokens: 32,
        completion_tokens: 9,
        total_tokens: 135,
        completion_tokens_details: { reasoning_tokens: 94 },
      }),
    ).toMatchObject({ inputTokens: 32, outputTokens: 103, reasoningTokens: 94 });
  });

  it.each([
    ['openrouter', 'error', 'error'],
    ['deepseek', 'insufficient_system_resource', 'error'],
    ['mistral', 'model_length', 'length'],
  ] as const)('%s: finish reason %s becomes %s', async (kind, reason, expected) => {
    const adapter = createOpenAiCompatibleAdapter({ mode: 'demo', kind });
    const { events } = await send(adapter, [
      { raw: ': OPENROUTER PROCESSING\n\n' },
      chunk({ reasoning: 'r', content: 'x' }),
      chunk({}, reason),
    ]);
    expect(events).toEqual([
      { type: 'reasoning_delta', text: 'r' },
      { type: 'text_delta', text: 'x' },
      { type: 'finish', reason: expected },
    ]);
  });
});

describe('OpenAI media', () => {
  const adapter = createOpenAiCompatibleAdapter({ mode: 'demo', kind: 'openai' });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]);
  const file = { data: new Uint8Array(png), mediaType: 'image/png' };
  const image = {
    type: 'image',
    model: 'm',
    prompt: 'a cat',
    count: 2,
    size: '1024x1024',
  } as const;

  it('generates images and counts what was delivered', async () => {
    upstream.enqueue({
      json: {
        data: [{ b64_json: png.toString('base64') }],
        usage: { input_tokens: 10, output_tokens: 6_000 },
      },
    });
    const result = await adapter.media!(image, ctx());
    expect(result).toMatchObject({
      demo: false,
      files: [{ mediaType: 'image/png' }],
      usage: { images: 1, inputTokens: 0, outputTokens: 0, source: 'provider' },
    });
    expect(upstream.requests.at(-1)).toMatchObject({
      path: '/images/generations',
      body: { model: 'upstream-model', prompt: 'a cat', n: 2, size: '1024x1024' },
    });
  });

  it('uploads the source of an edit and the audio of a transcription', async () => {
    upstream.enqueue({ json: { data: [{ b64_json: png.toString('base64') }] } });
    await adapter.media!({ ...image, source: file }, ctx());
    expect(upstream.requests.at(-1)?.path).toBe('/images/edits');
    expect(upstream.requests.at(-1)?.body.multipart).toContain(
      'name="image[]"; filename="input.png"',
    );

    const audio = { data: new Uint8Array([1]), mediaType: 'audio/webm;codecs=opus' };
    const transcription = { type: 'transcription', model: 'm', audio, durationSeconds: 4 } as const;
    upstream.enqueue({ json: { text: 'hi', usage: { type: 'duration', seconds: 5 } } });
    expect(await adapter.media!(transcription, ctx())).toMatchObject({
      text: 'hi',
      usage: { audioSeconds: 5 },
    });
    upstream.enqueue({ json: { text: 'hi' } });
    expect(await adapter.media!(transcription, ctx())).toMatchObject({
      usage: { audioSeconds: 4 },
    });
  });

  it('refuses what is not offered, unknown content and missing data', async () => {
    await expect(
      adapter.media!({ type: 'speech', model: 'm', text: 'a' }, ctx()),
    ).rejects.toMatchObject({ code: 'capability_unsupported', reachedProvider: false });
    for (const data of [[], [{ url: 'https://example.test/a.png' }], [{ b64_json: 'PGh0bWw+' }]]) {
      upstream.enqueue({ json: { data } });
      await expect(adapter.media!(image, ctx())).rejects.toMatchObject({ code: 'upstream_error' });
    }
  });
});

describe('provider matrix', () => {
  it('names an official source and a date for everything it claims about a live provider', () => {
    for (const [kind, facts] of Object.entries(PROVIDER_MATRIX)) {
      if (facts.status === 'live_unverified') {
        expect(facts.sources.length, kind).toBeGreaterThan(0);
        expect(facts.checkedOn, kind).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        if (facts.baseUrl) expect(facts.baseUrl, kind).toMatch(/^https:\/\/[^{}]+[^/]$/);
      } else if (facts.status === 'planned') {
        expect(facts, kind).toMatchObject({ baseUrl: null, sources: [] });
      }
    }
  });
});
