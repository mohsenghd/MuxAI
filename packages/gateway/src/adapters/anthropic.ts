// Claude Messages API. Shapes checked 2026-12-23 against
//   https://platform.claude.com/docs/en/api/messages/create
//   https://platform.claude.com/docs/en/build-with-claude/streaming
//   https://platform.claude.com/docs/en/api/versioning
//   https://platform.claude.com/docs/en/api/errors
//   https://platform.claude.com/docs/en/api/models/list
// Base URL: https://api.anthropic.com
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalStreamEvent,
  FinishReason,
  NormalizedUsage,
  ProviderAdapter,
  UpstreamContext,
} from '@muxai/contracts';
import { emptyUsage } from '@muxai/contracts';
import { toArgumentsObject } from '../dialects/common.ts';
import { UpstreamError } from '../errors.ts';
import {
  apiKeyOf,
  checkHealth,
  classify,
  count,
  endedEarly,
  isRecord,
  jsonPost,
  malformed,
  notOffered,
  openCall,
  parseJson,
  sseMessages,
  upstreamCode,
} from './http.ts';
import type { HttpAdapterConfig } from './http.ts';
import { anthropicVersion, forwards } from './ignored.ts';

/** `max_tokens` is mandatory; the gateway always sets it, this covers other callers. */
const FALLBACK_MAX_TOKENS = 4_096;

export function createAnthropicAdapter(config: HttpAdapterConfig): ProviderAdapter {
  return {
    kind: 'anthropic',
    chat: (req, ctx) => chat(req, ctx, config),
    healthCheck: (ctx) => checkHealth(ctx, config, '/v1/models?limit=1', headersFor),
  };
}

function headersFor(ctx: UpstreamContext): Record<string, string> {
  const apiKey = apiKeyOf(ctx);
  return {
    'anthropic-version': anthropicVersion(ctx.options),
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
  };
}

async function* chat(
  req: CanonicalChatRequest,
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const call = openCall(ctx, config);
  try {
    const response = await call.send(
      '/v1/messages',
      jsonPost({ ...headersFor(ctx), accept: 'text/event-stream' }, toBody(req, ctx)),
    );
    if (!response.body) throw malformed('empty response body');
    yield* toEvents(response.body);
  } catch (error) {
    yield { type: 'error', error: classify(error, call.deadline) };
  }
}

// ---------- Request ----------

type Block = Record<string, unknown>;

function toBody(req: CanonicalChatRequest, ctx: UpstreamContext): Record<string, unknown> {
  const route = { providerKind: 'anthropic', options: ctx.options } as const;
  const system: string[] = [];
  const messages: { role: 'user' | 'assistant'; content: Block[] }[] = [];
  for (const message of req.messages) {
    const parts: CanonicalContentPart[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content;
    if (message.role === 'system') {
      system.push(...parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])));
      continue;
    }
    const blocks = parts.flatMap(toBlocks);
    if (blocks.length === 0) continue;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const last = messages.at(-1);
    // The results of parallel tool calls have to be in one user message.
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }

  const body: Record<string, unknown> = {
    model: ctx.upstreamModel,
    max_tokens: req.maxOutputTokens ?? FALLBACK_MAX_TOKENS,
    messages,
    stream: true,
  };
  if (system.length > 0) body.system = system.join('\n\n');
  if (req.tools) {
    body.tools = req.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      input_schema: tool.parameters,
      ...(tool.strict === undefined ? {} : { strict: tool.strict }),
    }));
    const choice = toToolChoice(req);
    if (choice) body.tool_choice = choice;
  }
  const output: Record<string, unknown> = {};
  if (req.responseFormat?.type === 'json_object') {
    throw notOffered(
      'JSON mode without a schema is not supported for this model; send a JSON schema.',
      'json_object without a schema',
    );
  }
  if (req.responseFormat?.type === 'json_schema') {
    output.format = { type: 'json_schema', schema: req.responseFormat.schema };
  }
  if (req.reasoningEffort !== undefined && forwards(req, route, 'reasoning_effort')) {
    output.effort = req.reasoningEffort;
  }
  if (Object.keys(output).length > 0) body.output_config = output;
  if (req.stop) body.stop_sequences = req.stop;
  // The other dialects allow up to 2, this API up to 1.
  if (req.temperature !== undefined && forwards(req, route, 'temperature')) {
    body.temperature = Math.min(1, req.temperature);
  }
  if (req.topP !== undefined && forwards(req, route, 'top_p')) body.top_p = req.topP;
  return body;
}

function toToolChoice(req: CanonicalChatRequest): Record<string, unknown> | null {
  const single =
    req.parallelToolCalls === false && req.toolChoice !== 'none'
      ? { disable_parallel_tool_use: true }
      : {};
  if (req.toolChoice === undefined) {
    return req.parallelToolCalls === false ? { type: 'auto', ...single } : null;
  }
  if (typeof req.toolChoice === 'object') {
    return { type: 'tool', name: req.toolChoice.name, ...single };
  }
  return { type: req.toolChoice === 'required' ? 'any' : req.toolChoice, ...single };
}

function toBlocks(part: CanonicalContentPart): Block[] {
  switch (part.type) {
    case 'text':
      return part.text === '' ? [] : [{ type: 'text', text: part.text }];
    case 'image':
      if (part.base64) {
        return [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: part.mediaType ?? 'image/png',
              data: part.base64,
            },
          },
        ];
      }
      return part.url ? [{ type: 'image', source: { type: 'url', url: part.url } }] : [];
    case 'file':
      if (part.text === undefined) {
        throw notOffered('File input is not supported for this model.', 'file without text');
      }
      return [
        {
          type: 'document',
          source: { type: 'text', media_type: 'text/plain', data: part.text },
          ...(part.name ? { title: part.name } : {}),
        },
      ];
    case 'tool_call':
      return [
        {
          type: 'tool_use',
          id: part.id,
          name: part.name,
          input: toArgumentsObject(part.arguments),
        },
      ];
    case 'tool_result':
      return [
        {
          type: 'tool_result',
          tool_use_id: part.toolCallId,
          content: part.content,
          ...(part.isError ? { is_error: true } : {}),
        },
      ];
  }
}

// ---------- Response ----------

async function* toEvents(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  let usage: Record<string, unknown> = {};
  let finished = false;
  let tools = -1;
  let toolArguments = false;
  for await (const data of sseMessages(body)) {
    const event = parseJson(data);
    if (!isRecord(event)) throw malformed('event is not an object');
    switch (event.type) {
      case 'message_start':
        if (isRecord(event.message) && isRecord(event.message.usage)) usage = event.message.usage;
        break;
      case 'content_block_start': {
        const block = isRecord(event.content_block) ? event.content_block : {};
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          yield { type: 'text_delta', text: block.text };
        } else if (block.type === 'tool_use') {
          tools += 1;
          toolArguments = false;
          yield {
            type: 'tool_call_delta',
            index: tools,
            id: String(block.id),
            name: String(block.name),
          };
        }
        break;
      }
      case 'content_block_delta': {
        const delta = isRecord(event.delta) ? event.delta : {};
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          yield { type: 'text_delta', text: delta.text };
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          yield { type: 'reasoning_delta', text: delta.thinking };
        } else if (
          delta.type === 'input_json_delta' &&
          typeof delta.partial_json === 'string' &&
          delta.partial_json
        ) {
          toolArguments = true;
          yield { type: 'tool_call_delta', index: tools, argumentsDelta: delta.partial_json };
        }
        break;
      }
      case 'content_block_stop':
        // A tool without parameters sends no fragment; the other dialects expect an object.
        if (tools >= 0 && !toolArguments) {
          toolArguments = true;
          yield { type: 'tool_call_delta', index: tools, argumentsDelta: '{}' };
        }
        break;
      case 'message_delta': {
        // Cumulative; fields that are absent keep the value of message_start.
        if (isRecord(event.usage)) usage = { ...usage, ...event.usage };
        const reason = isRecord(event.delta) ? toFinishReason(event.delta.stop_reason) : null;
        if (reason) {
          finished = true;
          yield { type: 'finish', reason };
        }
        const normalized = normalizeAnthropicUsage(usage);
        if (normalized) yield { type: 'usage', usage: normalized };
        break;
      }
      case 'message_stop':
        return;
      case 'error':
        throw new UpstreamError('upstream_error', 'The model provider returned an error.', {
          detail: ['error inside stream', upstreamCode(data)].filter(Boolean).join(' '),
        });
      default: // ping, and event types added later
    }
  }
  if (!finished) throw endedEarly();
}

function toFinishReason(value: unknown): FinishReason | null {
  switch (value) {
    case null:
    case undefined:
      return null;
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/**
 * `input_tokens` excludes cache reads and writes; `output_tokens` includes thinking. `null` when
 * nothing usable was reported.
 */
export function normalizeAnthropicUsage(raw: Record<string, unknown>): NormalizedUsage | null {
  const input = count(raw.input_tokens);
  const output = count(raw.output_tokens);
  if (input === null || output === null) return null;
  const details = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : {};
  return {
    ...emptyUsage('provider'),
    inputTokens: input,
    cachedInputTokens: count(raw.cache_read_input_tokens) ?? 0,
    cacheWriteTokens: count(raw.cache_creation_input_tokens) ?? 0,
    outputTokens: output,
    reasoningTokens: Math.min(count(details.thinking_tokens) ?? 0, output),
    requests: 1,
  };
}
