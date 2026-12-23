// Responses and Gemini inbound dialects: parsing, refusals, response bodies and stream order.
import { describe, expect, it } from 'vitest';
import { emptyUsage, GatewayError } from '@muxai/contracts';
import type { CanonicalStreamEvent } from '@muxai/contracts';
import {
  GeminiStreamSerializer,
  OpenAiResponsesStreamSerializer,
  parseGeminiRequest,
  parseOpenAiResponsesRequest,
  toGeminiError,
  toGeminiResponse,
  toOpenAiResponse,
} from '../src/index.ts';

const usage = {
  ...emptyUsage('provider'),
  inputTokens: 10,
  cachedInputTokens: 4,
  cacheWriteTokens: 1,
  outputTokens: 7,
  reasoningTokens: 2,
};
const refusal = (run: () => unknown): { code: string; param: unknown } | null => {
  try {
    run();
    return null;
  } catch (error) {
    if (!(error instanceof GatewayError)) throw error;
    return { code: error.code, param: error.details.param };
  }
};
const answer: CanonicalStreamEvent[] = [
  { type: 'start', routeId: 'r', upstreamModel: 'u' },
  { type: 'text_delta', text: 'Hel' },
  { type: 'text_delta', text: 'lo' },
  { type: 'tool_call_delta', index: 0, id: 'c1', name: 'f', argumentsDelta: '{"a"' },
  { type: 'tool_call_delta', index: 0, argumentsDelta: ':1}' },
  { type: 'tool_call_delta', index: 1, id: 'c2', name: 'g', argumentsDelta: '{}' },
  { type: 'usage', usage },
  { type: 'finish', reason: 'tool_calls' },
] as CanonicalStreamEvent[];
const failed: CanonicalStreamEvent[] = [
  ...answer.slice(0, 2),
  { type: 'error', error: new GatewayError('upstream_error', 'broken') },
];

describe('Responses dialect', () => {
  const parse = (extra: object) =>
    parseOpenAiResponsesRequest({ model: 'm', input: 'Hi', ...extra });
  const identity = { id: 'x', created: 1, model: 'm', echo: parse({}).echo };

  it('turns items into messages and keeps one assistant turn together', () => {
    const { request, ignoredParameters } = parse({
      instructions: 'Be brief',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Look' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          ],
        },
        { type: 'reasoning', id: 'rs_1', summary: [] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One sec' }] },
        { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
        { type: 'function_call', call_id: 'c2', name: 'f', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: '1' },
        {
          type: 'function_call_output',
          call_id: 'c2',
          output: [{ type: 'input_text', text: '2' }],
        },
      ],
      tools: [{ type: 'function', name: 'f', parameters: { type: 'object' }, strict: true }],
      tool_choice: { type: 'function', name: 'f' },
      text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' } } },
      reasoning: { effort: 'low' },
      max_output_tokens: 50,
      store: true,
      service_tier: 'auto',
    });
    expect(request).toMatchObject({
      messages: [
        { role: 'system', content: 'Be brief' },
        { role: 'user', content: [{ type: 'text' }, { type: 'image', base64: 'AAAA' }] },
        {
          role: 'assistant',
          content: [{ text: 'One sec' }, { type: 'tool_call', id: 'c1' }, { id: 'c2' }],
        },
        { role: 'tool', content: [{ toolCallId: 'c1', content: '1' }] },
        { role: 'tool', content: [{ toolCallId: 'c2', content: '2' }] },
      ],
      tools: [{ name: 'f', strict: true }],
      toolChoice: { name: 'f' },
      responseFormat: { type: 'json_schema', name: 'out' },
      reasoningEffort: 'low',
      maxOutputTokens: 50,
    });
    expect(ignoredParameters).toEqual(['service_tier', 'store']);
  });

  it('names settings without effect inside text and reasoning', () => {
    const { ignoredParameters } = parse({
      text: { format: { type: 'text' }, verbosity: 'low' },
      reasoning: { effort: 'low', summary: 'auto' },
    });
    expect(ignoredParameters).toEqual(['text.verbosity', 'reasoning.summary']);
  });

  it('refuses what needs stored state or built-in tools', () => {
    expect(refusal(() => parse({ previous_response_id: 'resp_1' }))).toEqual({
      code: 'invalid_request',
      param: 'previous_response_id',
    });
    expect(refusal(() => parse({ background: true }))?.param).toBe('background');
    expect(refusal(() => parse({ tools: [{ type: 'web_search' }] }))?.code).toBe(
      'capability_unsupported',
    );
    expect(
      refusal(() =>
        parse({ input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'f' }] }] }),
      )?.code,
    ).toBe('capability_unsupported');
    expect(refusal(() => parse({ input: [{ type: 'item_reference', id: 'x' }] }))?.code).toBe(
      'capability_unsupported',
    );
    expect(refusal(() => parse({ input: [{ role: 'system', content: 'x' }] }))?.param).toBe(
      'input',
    );
  });

  it('reports tokens in the documented fields and truncation as incomplete', () => {
    const body = toOpenAiResponse(identity, {
      text: 'Hello',
      reasoning: '',
      toolCalls: [],
      finishReason: 'length',
      usage,
    });
    expect(body).toMatchObject({
      id: 'resp_x',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      store: false,
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello' }] }],
      usage: {
        input_tokens: 15,
        input_tokens_details: { cached_tokens: 4, cache_write_tokens: 1 },
        output_tokens: 7,
        output_tokens_details: { reasoning_tokens: 2 },
        total_tokens: 22,
      },
    });
  });

  const stream = (events: CanonicalStreamEvent[]) => {
    const serializer = new OpenAiResponsesStreamSerializer(identity);
    return events
      .map((event) => serializer.serialize(event))
      .join('')
      .trim()
      .split('\n\n')
      .map((frame) => {
        const [name, data = ''] = frame.split('\n');
        const json = JSON.parse(data.slice(6)) as Record<string, unknown> & { type: string };
        expect(name).toBe(`event: ${json.type}`);
        return json;
      });
  };

  it('streams the documented event sequence', () => {
    const frames = stream(answer);
    expect(frames.map((frame) => frame.type.replace('response.', ''))).toEqual([
      'created',
      'in_progress',
      'output_item.added',
      'content_part.added',
      'output_text.delta',
      'output_text.delta',
      'output_text.done',
      'content_part.done',
      'output_item.done',
      'output_item.added',
      'function_call_arguments.delta',
      'function_call_arguments.delta',
      'function_call_arguments.done',
      'output_item.done',
      'output_item.added',
      'function_call_arguments.delta',
      'function_call_arguments.done',
      'output_item.done',
      'completed',
    ]);
    expect(frames.map((frame) => frame.sequence_number)).toEqual(frames.map((_frame, i) => i));
    expect(frames.at(-1)).toMatchObject({
      response: {
        status: 'completed',
        output: [
          { type: 'message', content: [{ text: 'Hello' }] },
          { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"a":1}' },
          { type: 'function_call', call_id: 'c2', arguments: '{}' },
        ],
        usage: { total_tokens: 22 },
      },
    });
  });

  it('ends a broken stream with response.failed', () => {
    expect(stream(failed).at(-1)).toMatchObject({
      type: 'response.failed',
      response: {
        status: 'failed',
        error: { message: 'broken' },
        output: [{ status: 'incomplete' }],
      },
    });
  });
});

describe('Gemini dialect', () => {
  const contents = [{ parts: [{ text: 'Hi' }] }];
  const parse = (extra: object) => parseGeminiRequest('m', { contents, ...extra }, false);

  it('accepts both spellings, matches calls without IDs and leaves customer data alone', () => {
    const { request, ignoredParameters } = parse({
      system_instruction: { parts: [{ text: 'Be brief' }] },
      contents: [
        {
          role: 'user',
          parts: [{ text: 'Look' }, { inline_data: { mime_type: 'image/png', data: 'AAAA' } }],
        },
        {
          role: 'model',
          parts: [
            { text: 'hidden', thought: true },
            { functionCall: { name: 'f', args: { snake_key: 1 } }, thoughtSignature: 's' },
            { functionCall: { name: 'f', args: {} } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'f', response: { my_value: 1 } } },
            { functionResponse: { name: 'f', response: { my_value: 2 } } },
          ],
        },
      ],
      tools: [
        {
          function_declarations: [
            {
              name: 'f',
              parameters: {
                type: 'OBJECT',
                properties: {
                  snake_key: { type: 'INTEGER', nullable: true },
                  type: { type: 'STRING', maxLength: '5' },
                },
                required: ['snake_key'],
              },
            },
          ],
        },
      ],
      tool_config: { function_calling_config: { mode: 'ANY', allowed_function_names: ['f'] } },
      generation_config: {
        max_output_tokens: 20,
        stop_sequences: ['END'],
        top_k: 3,
        thinking_config: { thinking_level: 'LOW' },
        response_mime_type: 'application/json',
        response_schema: { type: 'OBJECT', properties: { a_b: { type: 'NUMBER' } } },
      },
      safety_settings: [],
    });
    expect(request).toEqual({
      model: 'm',
      stream: false,
      messages: [
        { role: 'system', content: 'Be brief' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', base64: 'AAAA', mediaType: 'image/png' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool_call', id: 'call_0', name: 'f', arguments: '{"snake_key":1}' },
            { type: 'tool_call', id: 'call_1', name: 'f', arguments: '{}' },
          ],
        },
        {
          role: 'tool',
          content: [{ type: 'tool_result', toolCallId: 'call_0', content: '{"my_value":1}' }],
        },
        {
          role: 'tool',
          content: [{ type: 'tool_result', toolCallId: 'call_1', content: '{"my_value":2}' }],
        },
      ],
      tools: [
        {
          name: 'f',
          parameters: {
            type: 'object',
            properties: {
              snake_key: { type: ['integer', 'null'] },
              type: { type: 'string', maxLength: 5 },
            },
            required: ['snake_key'],
          },
        },
      ],
      toolChoice: { name: 'f' },
      maxOutputTokens: 20,
      stop: ['END'],
      reasoningEffort: 'low',
      responseFormat: {
        type: 'json_schema',
        name: 'response',
        schema: { type: 'object', properties: { a_b: { type: 'number' } } },
      },
    });
    expect(ignoredParameters).toEqual(['safetySettings', 'topK']);
  });

  it('names thinking settings without effect', () => {
    const { ignoredParameters } = parseGeminiRequest(
      'm',
      {
        contents: [{ parts: [{ text: 'Hi' }] }],
        generation_config: { thinking_config: { thinking_budget: 10, thinking_level: 'LOW' } },
      },
      false,
    );
    expect(ignoredParameters).toEqual(['thinkingConfig.thinkingBudget']);
  });

  it('refuses what cannot be served', () => {
    const codes = [
      { tools: [{ googleSearch: {} }] },
      { cachedContent: 'cachedContents/1' },
      { contents: [{ parts: [{ fileData: { fileUri: 'x' } }] }] },
      { generationConfig: { responseModalities: ['IMAGE'] } },
    ].map((extra) => refusal(() => parse(extra))?.code);
    expect(codes).toEqual(Array(4).fill('capability_unsupported'));
    expect(refusal(() => parse({ generationConfig: { candidateCount: 2 } }))?.code).toBe(
      'invalid_request',
    );
    expect(
      refusal(() =>
        parse({ contents: [{ parts: [{ functionResponse: { name: 'f', response: {} } }] }] }),
      )?.param,
    ).toBe('contents[0].parts[0]');
    expect(refusal(() => parse({ contents: [] }))?.code).toBe('invalid_request');
  });

  it('reports usage without counting reasoning twice', () => {
    expect(
      toGeminiResponse(
        { id: 'x', model: 'm' },
        { text: 'Hello', reasoning: '', toolCalls: [], finishReason: 'length', usage },
      ),
    ).toEqual({
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'Hello' }] },
          finishReason: 'MAX_TOKENS',
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: 15,
        cachedContentTokenCount: 4,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 2,
        totalTokenCount: 22,
      },
      modelVersion: 'm',
      responseId: 'x',
    });
  });

  it('streams text at once and calls whole; errors use the Google envelope', () => {
    const stream = (events: CanonicalStreamEvent[]) => {
      const serializer = new GeminiStreamSerializer({ id: 'x', model: 'm' });
      return events
        .map((event) => serializer.serialize(event))
        .filter(Boolean)
        .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
    };
    const frames = stream(answer);
    expect(frames).toHaveLength(3);
    expect(frames.at(-1)).toMatchObject({
      candidates: [
        {
          content: {
            parts: [
              { functionCall: { id: 'c1', name: 'f', args: { a: 1 } } },
              { functionCall: { id: 'c2', name: 'g', args: {} } },
            ],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { totalTokenCount: 22 },
    });
    expect(stream(failed).at(-1)).toMatchObject({ error: { status: 'INTERNAL' } });
    expect(toGeminiError(new GatewayError('invalid_api_key', 'no'))).toMatchObject({
      error: { code: 401, status: 'UNAUTHENTICATED' },
    });
  });
});
