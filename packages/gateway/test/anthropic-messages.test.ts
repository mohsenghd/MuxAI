import { describe, expect, it } from 'vitest';
import { emptyUsage, GatewayError } from '@muxai/contracts';
import type { CanonicalStreamEvent } from '@muxai/contracts';
import {
  AnthropicStreamSerializer,
  parseAnthropicMessagesRequest,
  ServiceUnavailableError,
  toAnthropicError,
  toAnthropicMessage,
} from '../src/index.ts';

const base = { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] };
const parse = (extra: Record<string, unknown> = {}) =>
  parseAnthropicMessagesRequest({ ...base, ...extra });
const usage = {
  ...emptyUsage('provider'),
  inputTokens: 10,
  cachedInputTokens: 3,
  cacheWriteTokens: 2,
  outputTokens: 5,
};
const tool = { name: 'get_weather', description: 'd', input_schema: { type: 'object' } };

describe('request parsing', () => {
  it('converts system, tools, tool history and sampling', () => {
    const { request, ignoredParameters } = parse({
      system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hm', signature: 's' },
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Tabriz' } },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: [{ type: 'text', text: '20C' }],
            },
            { type: 'text', text: 'And tomorrow?' },
          ],
        },
      ],
      tools: [tool],
      tool_choice: { type: 'any', disable_parallel_tool_use: true },
      stop_sequences: ['END'],
      temperature: 0.2,
      top_p: 0.9,
      top_k: 5,
      metadata: { user_id: 'u' },
      stream: true,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object' } } },
    });
    expect(request).toEqual({
      model: 'm',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking.' },
            {
              type: 'tool_call',
              id: 'toolu_1',
              name: 'get_weather',
              arguments: '{"city":"Tabriz"}',
            },
          ],
        },
        { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'toolu_1', content: '20C' }] },
        { role: 'user', content: [{ type: 'text', text: 'And tomorrow?' }] },
      ],
      maxOutputTokens: 100,
      stream: true,
      tools: [{ name: 'get_weather', description: 'd', parameters: { type: 'object' } }],
      toolChoice: 'required',
      parallelToolCalls: false,
      stop: ['END'],
      temperature: 0.2,
      topP: 0.9,
      reasoningEffort: 'low',
      responseFormat: {
        type: 'json_schema',
        name: 'output',
        schema: { type: 'object' },
        strict: true,
      },
    });
    expect(ignoredParameters.sort()).toEqual(['metadata', 'top_k']);
  });

  it('converts images and plain-text documents', () => {
    const { request } = parse({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            {
              type: 'document',
              title: 'T',
              source: { type: 'text', media_type: 'text/plain', data: 'body' },
            },
          ],
        },
      ],
    });
    expect(request.messages[0]?.content).toEqual([
      { type: 'image', base64: 'AAAA', mediaType: 'image/png' },
      { type: 'file', fileId: 'inline', name: 'T', text: 'body' },
    ]);
  });

  it.each([
    ['missing max_tokens', { max_tokens: undefined }, 'invalid_request'],
    ['zero max_tokens', { max_tokens: 0 }, 'invalid_request'],
    ['a system message', { messages: [{ role: 'system', content: 'x' }] }, 'invalid_request'],
    [
      'a server tool',
      { tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
      'capability_unsupported',
    ],
    [
      'an unknown tool choice',
      { tools: [tool], tool_choice: { type: 'tool', name: 'x' } },
      'invalid_request',
    ],
    [
      'a PDF document',
      {
        messages: [
          { role: 'user', content: [{ type: 'document', source: { type: 'base64', data: 'A' } }] },
        ],
      },
      'capability_unsupported',
    ],
    [
      'a malformed block',
      { messages: [{ role: 'user', content: [{ type: 'text' }] }] },
      'invalid_request',
    ],
    [
      'a tool_use from the user',
      {
        messages: [
          { role: 'user', content: [{ type: 'tool_use', id: 'a', name: 'b', input: {} }] },
        ],
      },
      'capability_unsupported',
    ],
  ])('refuses %s', (_name, extra, code) => {
    expect(() => parse(extra)).toThrow(expect.objectContaining({ code }));
  });
});

describe('responses', () => {
  const identity = { id: 'msg_1', model: 'm' };
  it('builds a message with non-overlapping usage', () => {
    expect(
      toAnthropicMessage(identity, {
        text: 'Hello',
        reasoning: '',
        toolCalls: [{ id: 't1', name: 'get_weather', arguments: '{"a":1}' }],
        finishReason: 'tool_calls',
        usage,
      } as never),
    ).toEqual({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'm',
      content: [
        { type: 'text', text: 'Hello' },
        { type: 'tool_use', id: 't1', name: 'get_weather', input: { a: 1 } },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 5,
      },
    });
  });

  it('streams the documented event sequence', () => {
    const serializer = new AnthropicStreamSerializer(identity);
    const events: CanonicalStreamEvent[] = [
      { type: 'start', routeId: 'secret-route' },
      { type: 'reasoning_delta', text: 'private' },
      { type: 'text_delta', text: 'Hel' },
      { type: 'text_delta', text: 'lo' },
      { type: 'tool_call_delta', index: 0, id: 't1', name: 'f' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"a":' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '1}' },
      { type: 'tool_call_delta', index: 1, id: 't2', name: 'g', argumentsDelta: '{}' },
      { type: 'usage', usage },
      { type: 'finish', reason: 'tool_calls' },
    ];
    const wire = events.map((event) => serializer.serialize(event)).join('');
    expect(wire).not.toContain('secret-route');
    expect(wire).not.toContain('private');
    const frames = wire
      .trim()
      .split('\n\n')
      .map((text) => {
        const [name, data] = text.split('\n');
        const body = JSON.parse((data ?? '').slice(6)) as Record<string, unknown> & {
          type: string;
        };
        expect(name).toBe(`event: ${body.type}`);
        return body;
      });
    expect(frames.map((f) => [f.type, f.index])).toEqual([
      ['message_start', undefined],
      ['content_block_start', 0],
      ['content_block_delta', 0],
      ['content_block_delta', 0],
      ['content_block_stop', 0],
      ['content_block_start', 1],
      ['content_block_delta', 1],
      ['content_block_delta', 1],
      ['content_block_stop', 1],
      ['content_block_start', 2],
      ['content_block_delta', 2],
      ['content_block_stop', 2],
      ['message_delta', undefined],
      ['message_stop', undefined],
    ]);
    expect(frames[5]).toMatchObject({
      content_block: { type: 'tool_use', id: 't1', name: 'f', input: {} },
    });
    expect(frames[12]).toMatchObject({
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  });

  it('maps errors to the documented types', () => {
    const type = (error: GatewayError, status?: number) =>
      (toAnthropicError(error, 'req', status) as { error: { type: string } }).error.type;
    expect(type(new GatewayError('invalid_api_key', 'x'))).toBe('authentication_error');
    expect(type(new GatewayError('limit_exceeded', 'x'))).toBe('rate_limit_error');
    expect(type(new GatewayError('insufficient_credit', 'x'))).toBe('billing_error');
    expect(type(new ServiceUnavailableError('x'))).toBe('overloaded_error');
    expect(type(new GatewayError('invalid_request', 'x'), 404)).toBe('not_found_error');
    expect(toAnthropicError(new GatewayError('invalid_request', 'bad'), 'req')).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'bad' },
      request_id: 'req',
    });
  });
});
