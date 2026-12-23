// Inbound Anthropic Messages dialect. Shapes checked 2026-12-23 against
//   https://platform.claude.com/docs/en/api/messages/create
//   https://platform.claude.com/docs/en/build-with-claude/streaming
//   https://platform.claude.com/docs/en/api/errors
//
// Not supported, refused with 400: server tools, `file` sources, PDF documents, images inside tool
// results, `max_tokens: 0`. Without effect, named in the ignored-parameters header: `top_k`,
// `thinking`, `metadata`, `service_tier` and other unknown top-level fields. `cache_control` markers and
// thinking blocks in the history are accepted and dropped. Reasoning is not returned: a `thinking` block
// needs a signature only the original vendor can produce.
import { z } from 'zod';
import { emptyUsage, GatewayError } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalStreamEvent,
  FinishReason,
  GatewayErrorCode,
  NormalizedUsage,
} from '@muxai/contracts';
import type { CollectedResponse } from '../collector.ts';
import { ServiceUnavailableError } from '../errors.ts';
import { invalid, isHttpUrl, parseBody, unknownParameters } from './common.ts';

const text = z.looseObject({ type: z.literal('text'), text: z.string() });
const source = z.looseObject({
  type: z.string(),
  media_type: z.string().optional(),
  data: z.string().optional(),
  url: z.string().optional(),
});
const block = z.looseObject({ type: z.string() });
const toolName = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'must be 1-128 letters, digits, underscores or dashes');

const schema = z.looseObject({
  model: z.string().min(1).max(256),
  max_tokens: z.number().int().min(1, 'must be at least 1'),
  messages: z
    .array(
      z.looseObject({
        role: z.enum(['user', 'assistant']),
        content: z.union([z.string(), z.array(block)]),
      }),
    )
    .min(1),
  system: z.union([z.string(), z.array(text)]).nullish(),
  tools: z
    .array(
      z.looseObject({
        type: z.string().nullish(),
        name: toolName,
        description: z.string().optional(),
        input_schema: z.record(z.string(), z.unknown()).optional(),
        strict: z.boolean().nullish(),
      }),
    )
    .max(128)
    .nullish(),
  tool_choice: z
    .looseObject({
      type: z.enum(['auto', 'any', 'tool', 'none']),
      name: z.string().optional(),
      disable_parallel_tool_use: z.boolean().nullish(),
    })
    .nullish(),
  stop_sequences: z.array(z.string().min(1)).max(16).nullish(),
  temperature: z.number().min(0).max(1).nullish(),
  top_p: z.number().min(0).max(1).nullish(),
  stream: z.boolean().nullish(),
  output_config: z
    .looseObject({
      effort: z.string().min(1).max(32).nullish(),
      format: z
        .looseObject({ type: z.literal('json_schema'), schema: z.record(z.string(), z.unknown()) })
        .nullish(),
    })
    .nullish(),
});
const UNDERSTOOD = new Set(Object.keys(schema.shape));

export interface ParsedAnthropicMessages {
  request: CanonicalChatRequest;
  ignoredParameters: string[];
}

export function parseAnthropicMessagesRequest(body: unknown): ParsedAnthropicMessages {
  const input = parseBody(schema, body);
  const messages: CanonicalMessage[] = [];
  if (input.system) {
    const system =
      typeof input.system === 'string' ? input.system : input.system.map((b) => b.text).join('\n');
    if (system) messages.push({ role: 'system', content: system });
  }
  input.messages.forEach((message, i) =>
    messages.push(...toCanonical(message, `messages[${i}].content`)),
  );

  const request: CanonicalChatRequest = {
    model: input.model,
    messages,
    maxOutputTokens: input.max_tokens,
    stream: input.stream ?? false,
  };
  if (input.tools && input.tools.length > 0) {
    request.tools = input.tools.map((tool, i) => {
      if ((tool.type && tool.type !== 'custom') || !tool.input_schema) {
        throw unsupported(
          `Tool type '${tool.type ?? 'unknown'}' is not supported.`,
          `tools[${i}]`,
          'server_tools',
        );
      }
      return {
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        parameters: tool.input_schema,
        ...(typeof tool.strict === 'boolean' ? { strict: tool.strict } : {}),
      };
    });
  }
  const choice = input.tool_choice;
  if (choice) {
    if (!request.tools && choice.type !== 'none' && choice.type !== 'auto') {
      throw invalid("'tool_choice' requires 'tools'.", 'tool_choice');
    }
    if (request.tools) {
      if (choice.type === 'tool') {
        const { name } = choice;
        if (!name || !request.tools.some((tool) => tool.name === name)) {
          throw invalid("'tool_choice.name' is not in 'tools'.", 'tool_choice.name');
        }
        request.toolChoice = { name };
      } else {
        request.toolChoice = choice.type === 'any' ? 'required' : choice.type;
      }
      if (choice.disable_parallel_tool_use) request.parallelToolCalls = false;
    }
  }
  if (input.stop_sequences && input.stop_sequences.length > 0) request.stop = input.stop_sequences;
  if (typeof input.temperature === 'number') request.temperature = input.temperature;
  if (typeof input.top_p === 'number') request.topP = input.top_p;
  if (input.output_config?.effort) request.reasoningEffort = input.output_config.effort;
  if (input.output_config?.format) {
    request.responseFormat = {
      type: 'json_schema',
      name: 'output',
      schema: input.output_config.format.schema,
      strict: true,
    };
  }
  return { request, ignoredParameters: unknownParameters(input, UNDERSTOOD) };
}

function unsupported(message: string, param: string, capability: string): GatewayError {
  return new GatewayError('capability_unsupported', message, { param, capability });
}

/** A block of a known type with the wrong fields is an invalid request, not an unknown block. */
function read<T>(shape: z.ZodType<T>, value: unknown, param: string): T {
  const parsed = shape.safeParse(value);
  if (parsed.success) return parsed.data;
  throw invalid(`Invalid content block: ${parsed.error.issues[0]?.message ?? 'invalid'}`, param);
}

const imageBlock = z.looseObject({ source });
const documentBlock = z.looseObject({ source, title: z.string().nullish() });
const toolUseBlock = z.looseObject({ id: z.string().min(1), name: toolName, input: z.unknown() });
const toolResultBlock = z.looseObject({
  tool_use_id: z.string().min(1),
  content: z.union([z.string(), z.array(block)]).nullish(),
  is_error: z.boolean().nullish(),
});

function toCanonical(
  message: { role: 'user' | 'assistant'; content: string | { type: string }[] },
  param: string,
): CanonicalMessage[] {
  if (typeof message.content === 'string')
    return [{ role: message.role, content: message.content }];
  const results: CanonicalMessage[] = [];
  const parts: CanonicalContentPart[] = [];
  message.content.forEach((item, i) => {
    const at = `${param}[${i}]`;
    switch (item.type) {
      case 'text':
        parts.push({ type: 'text', text: read(text, item, at).text });
        return;
      case 'thinking':
      case 'redacted_thinking':
        if (message.role === 'assistant') return;
        break;
      case 'image':
        if (message.role === 'user') {
          parts.push(toImage(read(imageBlock, item, at).source, at));
          return;
        }
        break;
      case 'document':
        if (message.role === 'user') {
          const doc = read(documentBlock, item, at);
          if (doc.source.type !== 'text' || doc.source.data === undefined) {
            throw unsupported(
              'Only plain-text document sources are supported.',
              `${at}.source`,
              'documents',
            );
          }
          parts.push({
            type: 'file',
            fileId: 'inline',
            ...(doc.title ? { name: doc.title } : {}),
            text: doc.source.data,
          });
          return;
        }
        break;
      case 'tool_use':
        if (message.role === 'assistant') {
          const call = read(toolUseBlock, item, at);
          parts.push({
            type: 'tool_call',
            id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.input ?? {}),
          });
          return;
        }
        break;
      case 'tool_result':
        if (message.role === 'user') {
          const result = read(toolResultBlock, item, at);
          results.push({
            role: 'tool',
            content: [
              {
                type: 'tool_result',
                toolCallId: result.tool_use_id,
                content: toolResultText(result.content ?? '', at),
                ...(result.is_error ? { isError: true } : {}),
              },
            ],
          });
          return;
        }
        break;
      default:
        break;
    }
    throw unsupported(
      `Content blocks of type '${item.type}' are not supported here.`,
      at,
      item.type,
    );
  });
  // Tool results come first in a user turn; the text after them is the next user message.
  return parts.length > 0 || results.length === 0
    ? [...results, { role: message.role, content: parts }]
    : results;
}

function toImage(src: z.infer<typeof source>, at: string): CanonicalContentPart {
  if (src.type === 'base64' && src.data && /^image\/[a-z0-9.+-]+$/.test(src.media_type ?? '')) {
    if (!/^[A-Za-z0-9+/=]+$/.test(src.data))
      throw invalid('Image data is not valid base64.', `${at}.source.data`);
    return { type: 'image', base64: src.data, mediaType: src.media_type as string };
  }
  // The gateway never fetches this URL; it is passed to the provider.
  if (src.type === 'url' && src.url && isHttpUrl(src.url)) return { type: 'image', url: src.url };
  throw invalid('Expected a base64 image or an http(s) URL source.', `${at}.source`);
}

function toolResultText(content: string | { type: string }[], at: string): string {
  if (typeof content === 'string') return content;
  return content
    .map((item, i) => {
      if (item.type !== 'text') {
        throw unsupported(
          'Only text is supported in tool results.',
          `${at}.content[${i}]`,
          'tool_result_media',
        );
      }
      return read(text, item, `${at}.content[${i}]`).text;
    })
    .join('\n');
}

// ---------- Output ----------

/** Anthropic-style usage: `input_tokens` excludes cache reads and cache writes. */
export function toAnthropicUsage(usage: NormalizedUsage): Record<string, number> {
  return {
    input_tokens: usage.inputTokens,
    cache_creation_input_tokens: usage.cacheWriteTokens,
    cache_read_input_tokens: usage.cachedInputTokens,
    output_tokens: usage.outputTokens,
  };
}

/** Suppliers do not say which stop sequence matched, so `stop_sequence` is reported as `end_turn`. */
function toStopReason(reason: FinishReason): string {
  switch (reason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

/**
 * The official format needs an object. Arguments that are not valid JSON are passed on under a
 * marker key: the caller paid for them and its own schema check will reject them.
 */
function toInput(args: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(args || '{}');
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // reported below
  }
  return { _invalid_arguments: args };
}

export function toAnthropicMessage(
  identity: { id: string; model: string },
  response: CollectedResponse,
): Record<string, unknown> {
  return {
    id: identity.id,
    type: 'message',
    role: 'assistant',
    model: identity.model,
    content: [
      ...(response.text ? [{ type: 'text', text: response.text }] : []),
      ...response.toolCalls.map((call) => ({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: toInput(call.arguments),
      })),
    ],
    stop_reason: toStopReason(response.finishReason),
    stop_sequence: null,
    usage: toAnthropicUsage(response.usage ?? emptyUsage()),
  };
}

/**
 * Canonical events to the documented sequence: message_start, content blocks, message_delta,
 * message_stop. Usage is unknown until the end, so message_start carries zeros and message_delta
 * the cumulative totals.
 */
export class AnthropicStreamSerializer {
  private readonly identity: { id: string; model: string };
  private open: { index: number; key: string } | null = null;
  private blocks = 0;
  private usage: NormalizedUsage | null = null;

  constructor(identity: { id: string; model: string }) {
    this.identity = identity;
  }

  serialize(event: CanonicalStreamEvent): string {
    switch (event.type) {
      case 'start':
        return frame('message_start', {
          message: {
            id: this.identity.id,
            type: 'message',
            role: 'assistant',
            model: this.identity.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: toAnthropicUsage(emptyUsage()),
          },
        });
      case 'text_delta':
        return (
          this.ensure('text', { type: 'text', text: '' }) +
          this.delta({ type: 'text_delta', text: event.text })
        );
      case 'reasoning_delta':
        return '';
      case 'tool_call_delta':
        return (
          this.ensure(`tool:${event.index}`, {
            type: 'tool_use',
            id: event.id ?? `toolu_${this.identity.id}_${event.index}`,
            name: event.name ?? '',
            input: {},
          }) +
          (event.argumentsDelta
            ? this.delta({ type: 'input_json_delta', partial_json: event.argumentsDelta })
            : '')
        );
      case 'usage':
        this.usage = event.usage;
        return '';
      case 'finish':
        return (
          this.close() +
          frame('message_delta', {
            delta: { stop_reason: toStopReason(event.reason), stop_sequence: null },
            usage: toAnthropicUsage(this.usage ?? emptyUsage()),
          }) +
          frame('message_stop', {})
        );
      case 'error':
        return `event: error\ndata: ${JSON.stringify(toAnthropicError(event.error))}\n\n`;
    }
  }

  private ensure(key: string, block: Record<string, unknown>): string {
    if (this.open?.key === key) return '';
    const closing = this.close();
    this.open = { index: this.blocks, key };
    this.blocks += 1;
    return closing + frame('content_block_start', { index: this.open.index, content_block: block });
  }

  private delta(delta: Record<string, unknown>): string {
    return frame('content_block_delta', { index: this.open?.index ?? 0, delta });
  }

  private close(): string {
    if (!this.open) return '';
    const { index } = this.open;
    this.open = null;
    return frame('content_block_stop', { index });
  }
}

function frame(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

// ---------- Errors ----------

const ERROR_TYPE: Record<GatewayErrorCode, string> = {
  invalid_api_key: 'authentication_error',
  permission_denied: 'permission_error',
  model_not_found: 'not_found_error',
  capability_unsupported: 'invalid_request_error',
  invalid_request: 'invalid_request_error',
  insufficient_credit: 'billing_error',
  allowance_exhausted: 'billing_error',
  limit_exceeded: 'rate_limit_error',
  no_eligible_route: 'overloaded_error',
  provider_not_configured: 'api_error',
  upstream_error: 'api_error',
  upstream_timeout: 'timeout_error',
  internal_error: 'api_error',
};

/** `status` refines errors that have no gateway code of their own (unknown path, body too large). */
export function toAnthropicError(
  error: GatewayError,
  requestId?: string,
  status?: number,
): Record<string, unknown> {
  const type =
    error instanceof ServiceUnavailableError
      ? 'overloaded_error'
      : status === 404
        ? 'not_found_error'
        : status === 413
          ? 'request_too_large'
          : ERROR_TYPE[error.code];
  return {
    type: 'error',
    error: { type, message: error.message },
    ...(requestId === undefined ? {} : { request_id: requestId }),
  };
}
