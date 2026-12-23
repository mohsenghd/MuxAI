// Inbound OpenAI Chat Completions dialect.
// Shapes checked 2026-12-23 against the official reference:
//   https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/
//   https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/
//   https://developers.openai.com/api/reference/resources/models/methods/list/
//   https://developers.openai.com/api/docs/guides/prompt-caching/ (cached and cache-write tokens
//   are both subsets of the prompt total)
import { z } from 'zod';
import { emptyUsage, formatNanoUsd, GatewayError } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalResponseFormat,
  CanonicalStreamEvent,
  CanonicalTool,
  CanonicalToolChoice,
  FinishReason,
  ModelDescriptor,
  NormalizedUsage,
} from '@muxai/contracts';
import type { CollectedResponse } from '../collector.ts';
import { invalid, isHttpUrl, parseBody, parseImageDataUrl, unknownParameters } from './common.ts';
import { toOpenAiError } from './openai-errors.ts';

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const functionName = z.string().regex(NAME, 'must be 1-64 letters, digits, underscores or dashes');

const textPart = z.looseObject({ type: z.literal('text'), text: z.string() });
const textContent = z.union([z.string(), z.array(textPart).min(1)]);
const userPart = z.discriminatedUnion('type', [
  textPart,
  z.looseObject({
    type: z.literal('image_url'),
    image_url: z.looseObject({ url: z.string().min(1) }),
  }),
  z.looseObject({ type: z.literal('input_audio') }),
  z.looseObject({ type: z.literal('file') }),
]);
const assistantPart = z.discriminatedUnion('type', [
  textPart,
  z.looseObject({ type: z.literal('refusal'), refusal: z.string() }),
]);
const toolCall = z.looseObject({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.looseObject({ name: functionName, arguments: z.string() }),
});

const message = z.discriminatedUnion('role', [
  z.looseObject({
    role: z.literal('developer'),
    content: textContent,
    name: z.string().optional(),
  }),
  z.looseObject({ role: z.literal('system'), content: textContent, name: z.string().optional() }),
  z.looseObject({
    role: z.literal('user'),
    content: z.union([z.string(), z.array(userPart).min(1)]),
    name: z.string().optional(),
  }),
  z.looseObject({
    role: z.literal('assistant'),
    content: z.union([z.string(), z.array(assistantPart)]).nullish(),
    refusal: z.string().nullish(),
    tool_calls: z.array(toolCall).nullish(),
    name: z.string().optional(),
  }),
  z.looseObject({ role: z.literal('tool'), content: textContent, tool_call_id: z.string().min(1) }),
]);

const requestSchema = z.looseObject({
  model: z.string().min(1).max(256),
  messages: z.array(message).min(1),
  tools: z
    .array(
      z.looseObject({
        type: z.literal('function'),
        function: z.looseObject({
          name: functionName,
          description: z.string().optional(),
          parameters: z.record(z.string(), z.unknown()).optional(),
          strict: z.boolean().nullish(),
        }),
      }),
    )
    .max(128)
    .nullish(),
  tool_choice: z
    .union([
      z.enum(['none', 'auto', 'required']),
      z.looseObject({
        type: z.literal('function'),
        function: z.looseObject({ name: functionName }),
      }),
    ])
    .nullish(),
  response_format: z
    .discriminatedUnion('type', [
      z.looseObject({ type: z.literal('text') }),
      z.looseObject({ type: z.literal('json_object') }),
      z.looseObject({
        type: z.literal('json_schema'),
        json_schema: z.looseObject({
          name: functionName,
          schema: z.record(z.string(), z.unknown()).optional(),
          strict: z.boolean().nullish(),
        }),
      }),
    ])
    .nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  top_p: z.number().min(0).max(1).nullish(),
  max_tokens: z.number().int().positive().nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  stop: z.union([z.string().min(1), z.array(z.string().min(1)).max(4)]).nullish(),
  stream: z.boolean().nullish(),
  stream_options: z.looseObject({ include_usage: z.boolean().nullish() }).nullish(),
  n: z.number().int().nullish(),
  logprobs: z.boolean().nullish(),
  modalities: z.array(z.string()).nullish(),
  seed: z.number().int().nullish(),
  frequency_penalty: z.number().min(-2).max(2).nullish(),
  presence_penalty: z.number().min(-2).max(2).nullish(),
  parallel_tool_calls: z.boolean().nullish(),
  reasoning_effort: z.string().min(1).max(32).nullish(),
});

const UNDERSTOOD = new Set(Object.keys(requestSchema.shape));
/** Parameters that would change what the caller receives; refusing is the only honest answer. */
const REFUSED = ['audio', 'functions', 'function_call', 'web_search_options', 'top_logprobs'];

export interface ParsedOpenAiChat {
  request: CanonicalChatRequest;
  includeUsage: boolean;
  /** Accepted for client compatibility but without effect. Reported in a response header. */
  ignoredParameters: string[];
}

/** Validates the body and converts it. Throws GatewayError `invalid_request` with `param`. */
export function parseOpenAiChatRequest(body: unknown): ParsedOpenAiChat {
  const input = parseBody(requestSchema, body);

  for (const name of REFUSED) {
    if (input[name] !== undefined && input[name] !== null)
      throw invalid(`'${name}' is not supported.`, name);
  }
  if ((input.n ?? 1) !== 1) throw invalid("Only 'n' = 1 is supported.", 'n');
  if (input.logprobs) throw invalid("'logprobs' is not supported.", 'logprobs');
  if (input.modalities?.some((m) => m !== 'text'))
    throw invalid('Only text output is supported.', 'modalities');
  if (input.stream_options && !input.stream) {
    throw invalid("'stream_options' is only allowed when 'stream' is true.", 'stream_options');
  }
  if (
    input.max_tokens &&
    input.max_completion_tokens &&
    input.max_tokens !== input.max_completion_tokens
  ) {
    throw invalid("Set only one of 'max_tokens' and 'max_completion_tokens'.", 'max_tokens');
  }

  const request: CanonicalChatRequest = {
    model: input.model,
    messages: input.messages.map(toCanonicalMessage),
    stream: input.stream ?? false,
  };

  const tools = input.tools?.map(({ function: fn }): CanonicalTool => ({
    name: fn.name,
    ...(fn.description === undefined ? {} : { description: fn.description }),
    parameters: fn.parameters ?? { type: 'object', properties: {} },
    ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
  }));
  if (tools && tools.length > 0) request.tools = tools;

  if (input.tool_choice) {
    const choice: CanonicalToolChoice =
      typeof input.tool_choice === 'string'
        ? input.tool_choice
        : { name: input.tool_choice.function.name };
    if (choice !== 'none' && choice !== 'auto' && !request.tools) {
      throw invalid("'tool_choice' requires 'tools'.", 'tool_choice');
    }
    if (typeof choice === 'object' && !request.tools?.some((t) => t.name === choice.name)) {
      throw invalid(`'tool_choice' names a function that is not in 'tools'.`, 'tool_choice');
    }
    if (request.tools) request.toolChoice = choice;
  }

  const format = input.response_format;
  if (format) {
    let canonical: CanonicalResponseFormat;
    if (format.type === 'json_schema') {
      canonical = {
        type: 'json_schema',
        name: format.json_schema.name,
        schema: format.json_schema.schema ?? {},
      };
      if (typeof format.json_schema.strict === 'boolean')
        canonical.strict = format.json_schema.strict;
    } else {
      canonical = { type: format.type };
    }
    request.responseFormat = canonical;
  }

  if (typeof input.temperature === 'number') request.temperature = input.temperature;
  if (typeof input.top_p === 'number') request.topP = input.top_p;
  const maxTokens = input.max_completion_tokens ?? input.max_tokens;
  if (maxTokens) request.maxOutputTokens = maxTokens;
  if (input.stop) {
    const stop = typeof input.stop === 'string' ? [input.stop] : input.stop;
    if (stop.length > 0) request.stop = stop;
  }

  if (typeof input.seed === 'number') request.seed = input.seed;
  if (typeof input.frequency_penalty === 'number')
    request.frequencyPenalty = input.frequency_penalty;
  if (typeof input.presence_penalty === 'number') request.presencePenalty = input.presence_penalty;
  if (typeof input.parallel_tool_calls === 'boolean')
    request.parallelToolCalls = input.parallel_tool_calls;
  if (input.reasoning_effort) request.reasoningEffort = input.reasoning_effort;

  return {
    request,
    includeUsage: input.stream_options?.include_usage ?? false,
    ignoredParameters: unknownParameters(input, UNDERSTOOD),
  };
}

function joinText(content: string | { text: string }[]): string {
  return typeof content === 'string' ? content : content.map((p) => p.text).join('\n');
}

function toCanonicalMessage(input: z.infer<typeof message>, index: number): CanonicalMessage {
  switch (input.role) {
    case 'developer':
    case 'system':
      return {
        role: 'system',
        content: joinText(input.content),
        ...(input.name ? { name: input.name } : {}),
      };
    case 'user': {
      const content =
        typeof input.content === 'string'
          ? input.content
          : input.content.map((part, i) => toUserPart(part, `messages[${index}].content[${i}]`));
      return { role: 'user', content, ...(input.name ? { name: input.name } : {}) };
    }
    case 'assistant': {
      const calls = input.tool_calls ?? [];
      const text =
        typeof input.content === 'string'
          ? input.content
          : (input.content ?? []).map((p) => (p.type === 'text' ? p.text : p.refusal)).join('\n') ||
            (input.refusal ?? '');
      if (calls.length === 0) {
        if (input.content === null || input.content === undefined) {
          if (!input.refusal) {
            throw invalid(
              "Assistant messages need 'content' or 'tool_calls'.",
              `messages[${index}].content`,
            );
          }
        }
        return { role: 'assistant', content: text };
      }
      const parts: CanonicalContentPart[] = text ? [{ type: 'text', text }] : [];
      for (const call of calls) {
        parts.push({
          type: 'tool_call',
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
      return { role: 'assistant', content: parts };
    }
    case 'tool':
      return {
        role: 'tool',
        content: [
          { type: 'tool_result', toolCallId: input.tool_call_id, content: joinText(input.content) },
        ],
      };
  }
}

function toUserPart(part: z.infer<typeof userPart>, param: string): CanonicalContentPart {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'image_url': {
      const { url } = part.image_url;
      const data = parseImageDataUrl(url);
      if (data) return { type: 'image', ...data };
      // The gateway never fetches this URL; it is passed to the provider.
      if (isHttpUrl(url)) return { type: 'image', url };
      throw invalid(
        'Expected an http(s) URL or a base64 image data URL.',
        `${param}.image_url.url`,
      );
    }
    case 'input_audio':
    case 'file':
      throw new GatewayError(
        'capability_unsupported',
        `Content parts of type '${part.type}' are not supported.`,
        {
          capability: part.type,
          param: `${param}.type`,
        },
      );
  }
}

// ---------- Output ----------

export interface OpenAiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number; cache_write_tokens: number };
  completion_tokens_details: { reasoning_tokens: number };
}

export function toOpenAiUsage(usage: NormalizedUsage): OpenAiUsage {
  const prompt = usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: usage.outputTokens,
    total_tokens: prompt + usage.outputTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cachedInputTokens,
      cache_write_tokens: usage.cacheWriteTokens,
    },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
  };
}

function toOpenAiFinish(reason: FinishReason): string {
  // `error` never reaches a serializer: the router turns it into an error event.
  return reason === 'error' ? 'stop' : reason;
}

export interface CompletionIdentity {
  id: string;
  /** Unix seconds. */
  created: number;
  /** The model the customer asked for. */
  model: string;
}

export function toOpenAiChatCompletion(
  identity: CompletionIdentity,
  response: CollectedResponse,
): Record<string, unknown> {
  return {
    id: identity.id,
    object: 'chat.completion',
    created: identity.created,
    model: identity.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: response.text === '' && response.toolCalls.length > 0 ? null : response.text,
          refusal: null,
          ...(response.toolCalls.length > 0
            ? {
                tool_calls: response.toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        },
        logprobs: null,
        finish_reason: toOpenAiFinish(response.finishReason),
      },
    ],
    usage: toOpenAiUsage(response.usage ?? emptyUsage()),
  };
}

export const SSE_DONE = 'data: [DONE]\n\n';

/**
 * Canonical events to SSE frames. Reasoning deltas have no field in this dialect and are not
 * forwarded (their tokens still appear in the usage details). An error after content is sent as
 * a `data: {"error": ...}` frame without a closing `[DONE]`, so clients cannot mistake a cut
 * answer for a complete one.
 */
export class OpenAiChatStreamSerializer {
  private readonly identity: CompletionIdentity;
  private readonly includeUsage: boolean;

  constructor(identity: CompletionIdentity, includeUsage: boolean) {
    this.identity = identity;
    this.includeUsage = includeUsage;
  }

  private pendingUsage: NormalizedUsage | null = null;

  serialize(event: CanonicalStreamEvent): string {
    switch (event.type) {
      case 'start':
        return this.chunk({ role: 'assistant', content: '' }, null);
      case 'text_delta':
        return this.chunk({ content: event.text }, null);
      case 'reasoning_delta':
        return '';
      case 'tool_call_delta': {
        const opening = event.id !== undefined;
        return this.chunk(
          {
            tool_calls: [
              {
                index: event.index,
                ...(opening ? { id: event.id, type: 'function' } : {}),
                function: {
                  ...(event.name === undefined ? {} : { name: event.name }),
                  arguments: event.argumentsDelta ?? '',
                },
              },
            ],
          },
          null,
        );
      }
      case 'usage':
        this.pendingUsage = event.usage;
        return '';
      case 'finish': {
        let out = this.chunk({}, toOpenAiFinish(event.reason));
        if (this.includeUsage) {
          out += frame({
            ...this.base(),
            choices: [],
            usage: toOpenAiUsage(this.pendingUsage ?? emptyUsage()),
          });
        }
        return out + SSE_DONE;
      }
      case 'error':
        return frame(toOpenAiError(event.error));
    }
  }

  private base(): Record<string, unknown> {
    const { id, created, model } = this.identity;
    return { id, object: 'chat.completion.chunk', created, model };
  }

  private chunk(delta: Record<string, unknown>, finishReason: string | null): string {
    return frame({
      ...this.base(),
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
      ...(this.includeUsage ? { usage: null } : {}),
    });
  }
}

function frame(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

/** `muxai` is an extension: capabilities, limits and the caller's own prices. Never supplier data. */
export function toOpenAiModel(
  model: ModelDescriptor & { kind: string; createdAt: Date },
): Record<string, unknown> {
  const { capabilities, prices } = model;
  const perUnit = prices && {
    image: prices.perImage,
    audio_second: prices.perAudioSecond,
    video_second: prices.perVideoSecond,
    request: prices.perRequest,
  };
  return {
    id: model.id,
    object: 'model',
    created: Math.floor(model.createdAt.getTime() / 1000),
    owned_by: 'muxai',
    muxai: {
      display_name: model.displayName,
      kind: model.kind.toLowerCase(),
      demo: model.demo,
      capabilities: {
        streaming: capabilities.streaming,
        tools: capabilities.tools,
        structured_output: capabilities.structuredOutput,
        vision: capabilities.vision,
        embeddings: capabilities.embeddings,
      },
      context_window: model.contextWindow,
      max_output_tokens: model.maxOutputTokens,
      prices: prices && {
        currency: 'USD',
        per_million_tokens: {
          input: formatNanoUsd(prices.input),
          cached_input: formatNanoUsd(prices.cachedInput),
          cache_write: formatNanoUsd(prices.cacheWrite),
          output: formatNanoUsd(prices.output),
        },
        per_unit: Object.fromEntries(
          Object.entries(perUnit ?? {}).flatMap(([unit, price]) =>
            price === undefined ? [] : [[unit, formatNanoUsd(price)]],
          ),
        ),
      },
    },
  };
}
