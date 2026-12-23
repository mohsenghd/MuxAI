import { BillingError, GatewayError } from '@muxai/contracts';
import type { CanonicalStreamEvent, NormalizedUsage } from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import {
  billingToGatewayError,
  collectChat,
  errorHeaders,
  OpenAiChatStreamSerializer,
  parseOpenAiChatRequest,
  toOpenAiChatCompletion,
  toOpenAiError,
} from '../src/index.ts';

const minimal = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
const tool = {
  type: 'function',
  function: { name: 'get_weather', parameters: { type: 'object' } },
};

function failure(body: unknown): GatewayError {
  try {
    parseOpenAiChatRequest(body);
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error('expected a GatewayError');
}

describe('request parsing', () => {
  it('converts a full request', () => {
    const { request, includeUsage, ignoredParameters } = parseOpenAiChatRequest({
      model: 'muxai-demo-large',
      messages: [
        {
          role: 'developer',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          ],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Tehran"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
      ],
      tools: [{ ...tool, function: { ...tool.function, description: 'd', strict: true } }],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'out', schema: { type: 'object' }, strict: true },
      },
      temperature: 0,
      top_p: 0.5,
      max_completion_tokens: 50,
      stop: 'END',
      stream: true,
      stream_options: { include_usage: true },
      seed: 7,
      frequency_penalty: 0.5,
      presence_penalty: -0.5,
      parallel_tool_calls: false,
      reasoning_effort: 'low',
      user: 'u',
    });
    expect(request).toEqual({
      model: 'muxai-demo-large',
      messages: [
        { role: 'system', content: 'a\nb' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', mediaType: 'image/png', base64: 'AAAA' },
            { type: 'image', url: 'https://example.com/a.png' },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              id: 'call_1',
              name: 'get_weather',
              arguments: '{"city":"Tehran"}',
            },
          ],
        },
        {
          role: 'tool',
          content: [{ type: 'tool_result', toolCallId: 'call_1', content: 'sunny' }],
        },
      ],
      tools: [
        { name: 'get_weather', description: 'd', parameters: { type: 'object' }, strict: true },
      ],
      toolChoice: { name: 'get_weather' },
      responseFormat: {
        type: 'json_schema',
        name: 'out',
        schema: { type: 'object' },
        strict: true,
      },
      temperature: 0,
      topP: 0.5,
      maxOutputTokens: 50,
      stop: ['END'],
      stream: true,
      seed: 7,
      frequencyPenalty: 0.5,
      presencePenalty: -0.5,
      parallelToolCalls: false,
      reasoningEffort: 'low',
    });
    expect(includeUsage).toBe(true);
    expect(ignoredParameters.sort()).toEqual(['user']);
  });

  it('defaults to a non-streaming request and accepts explicit nulls', () => {
    const { request } = parseOpenAiChatRequest({
      ...minimal,
      temperature: null,
      stop: null,
      tools: null,
      stream: null,
    });
    expect(request).toEqual({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    });
  });

  it.each([
    ['no body', undefined, undefined],
    ['missing model', { messages: minimal.messages }, 'model'],
    ['empty messages', { model: 'm', messages: [] }, 'messages'],
    ['temperature out of range', { ...minimal, temperature: 3 }, 'temperature'],
    ['n > 1', { ...minimal, n: 2 }, 'n'],
    ['fractional max_tokens', { ...minimal, max_tokens: 1.5 }, 'max_tokens'],
    [
      'conflicting token limits',
      { ...minimal, max_tokens: 1, max_completion_tokens: 2 },
      'max_tokens',
    ],
    [
      'stream_options without stream',
      { ...minimal, stream_options: { include_usage: true } },
      'stream_options',
    ],
    ['tool_choice without tools', { ...minimal, tool_choice: 'required' }, 'tool_choice'],
    [
      'unknown named tool',
      { ...minimal, tools: [tool], tool_choice: { type: 'function', function: { name: 'x' } } },
      'tool_choice',
    ],
    ['deprecated functions', { ...minimal, functions: [{ name: 'x' }] }, 'functions'],
    [
      'assistant without content',
      { model: 'm', messages: [{ role: 'assistant' }] },
      'messages[0].content',
    ],
    [
      'non-http image',
      {
        model: 'm',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'file:///etc/passwd' } }],
          },
        ],
      },
      'messages[0].content[0].image_url.url',
    ],
  ])('rejects %s', (_name, body, param) => {
    const error = failure(body);
    expect(error.code).toBe('invalid_request');
    expect(error.details.param).toBe(param);
  });

  it('refuses audio input as an unsupported capability', () => {
    const error = failure({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: 'AA', format: 'wav' } }],
        },
      ],
    });
    expect(error).toMatchObject({
      code: 'capability_unsupported',
      details: { capability: 'input_audio' },
    });
  });
});

const usage: NormalizedUsage = {
  inputTokens: 5,
  cachedInputTokens: 3,
  cacheWriteTokens: 2,
  outputTokens: 7,
  reasoningTokens: 4,
  images: 0,
  audioSeconds: 0,
  videoSeconds: 0,
  requests: 1,
  source: 'provider',
};
const identity = { id: 'chatcmpl-1', created: 1_700_000_000, model: 'm' };
const events: CanonicalStreamEvent[] = [
  { type: 'start', routeId: 'secret-route' },
  { type: 'reasoning_delta', text: 'thinking' },
  { type: 'text_delta', text: 'Hel' },
  { type: 'text_delta', text: 'lo' },
  { type: 'tool_call_delta', index: 0, id: 'call_1', name: 'f', argumentsDelta: '' },
  { type: 'tool_call_delta', index: 0, argumentsDelta: '{}' },
  { type: 'usage', usage },
  { type: 'finish', reason: 'tool_calls' },
];
async function* stream(list: CanonicalStreamEvent[]): AsyncGenerator<CanonicalStreamEvent> {
  yield* list;
}
const openAiUsage = {
  prompt_tokens: 10,
  completion_tokens: 7,
  total_tokens: 17,
  prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
  completion_tokens_details: { reasoning_tokens: 4 },
};

describe('output', () => {
  it('serializes a collected response', async () => {
    expect(toOpenAiChatCompletion(identity, await collectChat(stream(events)))).toEqual({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: 'm',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'Hello',
            refusal: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } },
            ],
          },
          logprobs: null,
          finish_reason: 'tool_calls',
        },
      ],
      usage: openAiUsage,
    });
  });

  it('serializes SSE chunks with a final usage chunk and [DONE]', () => {
    const serializer = new OpenAiChatStreamSerializer(identity, true);
    const text = events.map((e) => serializer.serialize(e)).join('');
    expect(text).not.toContain('secret-route');
    const frames = text
      .split('\n\n')
      .filter(Boolean)
      .map((f) => f.replace(/^data: /, ''));
    expect(frames.pop()).toBe('[DONE]');
    const chunks = frames.map(
      (f) =>
        JSON.parse(f) as {
          object: string;
          usage: unknown;
          choices: { delta: unknown; finish_reason: unknown }[];
        },
    );
    expect(chunks.every((c) => c.object === 'chat.completion.chunk')).toBe(true);
    expect(chunks.map((c) => c.choices[0]?.delta)).toEqual([
      { role: 'assistant', content: '' },
      { content: 'Hel' },
      { content: 'lo' },
      {
        tool_calls: [
          { index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '' } },
        ],
      },
      { tool_calls: [{ index: 0, function: { arguments: '{}' } }] },
      {},
      undefined,
    ]);
    expect(chunks.map((c) => c.choices[0]?.finish_reason)).toEqual([
      null,
      null,
      null,
      null,
      null,
      'tool_calls',
      undefined,
    ]);
    expect(chunks.slice(0, -1).every((c) => c.usage === null)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: openAiUsage });
  });

  it('omits usage unless requested', () => {
    const serializer = new OpenAiChatStreamSerializer(identity, false);
    expect(events.map((e) => serializer.serialize(e)).join('')).not.toContain('usage');
  });

  it('ends an interrupted stream with an error frame and no [DONE]', () => {
    const out = new OpenAiChatStreamSerializer(identity, true).serialize({
      type: 'error',
      error: new GatewayError('upstream_error', 'failed'),
    });
    expect(out).toBe(
      'data: {"error":{"message":"failed","type":"server_error","param":null,"code":"upstream_error"}}\n\n',
    );
  });

  it('refuses to present a cut stream as complete', async () => {
    await expect(collectChat(stream([{ type: 'text_delta', text: 'x' }]))).rejects.toMatchObject({
      code: 'upstream_error',
    });
  });
});

describe('errors', () => {
  it('maps rate limits with Retry-After', () => {
    const error = new GatewayError('limit_exceeded', 'slow', { retryAfterSeconds: 12 });
    expect(toOpenAiError(error).error).toMatchObject({
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
    });
    expect(errorHeaders(error, new Date())).toEqual({ 'retry-after': '12' });
  });

  it('describes the limit that refused, and no reset when waiting cannot help', () => {
    const details = { metric: 'tokens', scope: 'api_key', window: '1h', limit: 100, current: 130 };
    const never = new GatewayError('limit_exceeded', 'x', {
      ...details,
      scope: 'api_key',
      retryable: false,
    });
    expect(errorHeaders(never, new Date())).toEqual({
      'x-ratelimit-limit-tokens': '100',
      'x-ratelimit-remaining-tokens': '0',
      'x-muxai-limit-used': '130',
      'x-muxai-limit-scope': 'api_key',
      'x-muxai-limit-window': '1h',
      'x-should-retry': 'false',
    });
  });

  it('tells SDKs not to retry spending caps', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const error = billingToGatewayError(
      new BillingError('BUDGET_EXCEEDED', 'internal text', { resetAt: '2026-01-01T00:01:00Z' }),
    );
    expect(error.httpStatus).toBe(429);
    expect(toOpenAiError(error).error).toMatchObject({
      type: 'insufficient_quota',
      code: 'spend_limit_exceeded',
    });
    expect(errorHeaders(error, now)).toEqual({
      'retry-after': '60',
      'x-should-retry': 'false',
    });
  });
});
