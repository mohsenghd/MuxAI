// Amazon Bedrock, ConverseStream. Shapes checked 2026-12-23 against
//   https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html and its data types
//   https://docs.aws.amazon.com/bedrock/latest/userguide/tool-use-client-side.html
//   https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html (token counts)
//   https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html (signing name)
// Base URL: https://bedrock-runtime.{region}.amazonaws.com
import { emptyUsage } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalStreamEvent,
  FinishReason,
  NormalizedUsage,
  ProviderAdapter,
  UpstreamContext,
} from '@muxai/contracts';
import { toArgumentsObject } from '../dialects/common.ts';
import { UpstreamError } from '../errors.ts';
import { eventStreamMessages } from './aws-event-stream.ts';
import type { EventStreamMessage } from './aws-event-stream.ts';
import { signAws, uriEncode } from './aws-sigv4.ts';
import {
  checkHealth,
  classify,
  count,
  credentialOf,
  endedEarly,
  isRecord,
  malformed,
  notConfigured,
  notOffered,
  openCall,
  parseJson,
} from './http.ts';
import type { HttpAdapterConfig } from './http.ts';
import { forwards } from './ignored.ts';

const SERVICE = 'bedrock';
const IMAGE_FORMATS = new Set(['png', 'jpeg', 'gif', 'webp']);

export function createBedrockAdapter(config: HttpAdapterConfig): ProviderAdapter {
  return {
    kind: 'bedrock',
    chat: (req, ctx) => chat(req, ctx, config),
    // Free, and on the same host as the models.
    healthCheck: (ctx) =>
      checkHealth(ctx, config, '/async-invoke?maxResults=1', (_, url) =>
        signed(ctx, { method: 'GET', url }),
      ),
  };
}

function signed(
  ctx: UpstreamContext,
  request: { method: string; url: URL; headers?: Record<string, string>; body?: string },
): Record<string, string> {
  const { sessionToken } = ctx.credentials;
  const credentials = {
    accessKeyId: credentialOf(ctx, 'accessKeyId'),
    secretAccessKey: credentialOf(ctx, 'secretAccessKey'),
    ...(sessionToken ? { sessionToken } : {}),
  };
  return signAws(request, credentials, { region: regionOf(ctx, request.url), service: SERVICE });
}

function regionOf(ctx: UpstreamContext, url: URL): string {
  const region =
    ctx.options.region ??
    /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/.exec(url.hostname)?.[1];
  if (typeof region !== 'string' || !/^[a-z0-9-]{1,50}$/.test(region))
    throw notConfigured('missing region');
  return region;
}

async function* chat(
  req: CanonicalChatRequest,
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const call = openCall(ctx, config);
  try {
    const body = JSON.stringify(toBody(req, ctx));
    const response = await call.send(
      `/model/${uriEncode(ctx.upstreamModel)}/converse-stream`,
      (url) => {
        const headers = { 'content-type': 'application/json' };
        return {
          method: 'POST',
          headers: signed(ctx, { method: 'POST', url, headers, body }),
          body,
        };
      },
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
  const route = { providerKind: 'bedrock', options: ctx.options } as const;
  const system: Block[] = [];
  const messages: { role: 'user' | 'assistant'; content: Block[] }[] = [];
  for (const message of req.messages) {
    const parts: CanonicalContentPart[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content;
    if (message.role === 'system') {
      for (const part of parts)
        if (part.type === 'text' && part.text !== '') system.push({ text: part.text });
      continue;
    }
    const blocks = parts.flatMap(toBlocks);
    if (blocks.length === 0) continue;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const last = messages.at(-1);
    // The results of parallel tool calls belong into one user message.
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }

  const inference: Record<string, unknown> = {};
  if (req.maxOutputTokens !== undefined) inference.maxTokens = req.maxOutputTokens;
  if (req.stop) inference.stopSequences = req.stop;
  // The other dialects allow up to 2, this API up to 1.
  if (req.temperature !== undefined && forwards(req, route, 'temperature'))
    inference.temperature = Math.min(1, req.temperature);
  if (req.topP !== undefined && forwards(req, route, 'top_p')) inference.topP = req.topP;

  const output: Record<string, unknown> = {};
  if (req.responseFormat?.type === 'json_object') {
    throw notOffered(
      'JSON mode without a schema is not supported for this model; send a JSON schema.',
      'json_object without a schema',
    );
  }
  if (req.responseFormat?.type === 'json_schema') {
    const { name, schema } = req.responseFormat;
    output.textFormat = {
      type: 'json_schema',
      structure: {
        jsonSchema: {
          schema: JSON.stringify(schema),
          ...(name === undefined ? {} : { name }),
        },
      },
    };
  }
  if (req.reasoningEffort !== undefined && forwards(req, route, 'reasoning_effort'))
    output.effort = req.reasoningEffort;

  const tools = toToolConfig(req);
  return {
    messages,
    ...(system.length > 0 ? { system } : {}),
    ...(Object.keys(inference).length > 0 ? { inferenceConfig: inference } : {}),
    ...(tools ? { toolConfig: tools } : {}),
    ...(Object.keys(output).length > 0 ? { outputConfig: output } : {}),
  };
}

function toToolConfig(req: CanonicalChatRequest): Record<string, unknown> | null {
  if (!req.tools) return null;
  if (req.toolChoice === 'none') {
    // There is no such choice here. Leaving the tools out does the same, unless the conversation uses them.
    const used = req.messages.some(
      ({ content }) =>
        typeof content !== 'string' &&
        content.some((part) => part.type === 'tool_call' || part.type === 'tool_result'),
    );
    if (!used) return null;
    throw notOffered(
      'tool_choice "none" is not supported for this model after tools have been used.',
      'tool_choice none',
    );
  }
  const choice = req.toolChoice;
  return {
    tools: req.tools.map((tool) => ({
      toolSpec: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: { json: tool.parameters },
        ...(tool.strict === undefined ? {} : { strict: tool.strict }),
      },
    })),
    ...(choice === undefined
      ? {}
      : {
          toolChoice:
            typeof choice === 'object'
              ? { tool: { name: choice.name } }
              : choice === 'required'
                ? { any: {} }
                : { auto: {} },
        }),
  };
}

function toBlocks(part: CanonicalContentPart): Block[] {
  switch (part.type) {
    case 'text':
      return part.text === '' ? [] : [{ text: part.text }];
    case 'image': {
      if (!part.base64) {
        throw notOffered(
          'Image URLs are not supported for this model; send the image as base64 data.',
          'image URL',
        );
      }
      const format = (part.mediaType ?? 'image/png').replace(/^image\//, '');
      if (!IMAGE_FORMATS.has(format)) {
        throw notOffered('This image format is not supported for this model.', 'image format');
      }
      return [{ image: { format, source: { bytes: part.base64 } } }];
    }
    case 'file':
      if (part.text === undefined) {
        throw notOffered('File input is not supported for this model.', 'file without text');
      }
      return [{ text: `${part.name ? `[${part.name}]\n` : ''}${part.text}` }];
    case 'tool_call':
      return [
        {
          toolUse: {
            toolUseId: part.id,
            name: part.name,
            input: toArgumentsObject(part.arguments),
          },
        },
      ];
    case 'tool_result':
      return [
        {
          toolResult: {
            toolUseId: part.toolCallId,
            content: part.content === '' ? [] : [{ text: part.content }],
            // Not every model takes a status, so only a failure is marked.
            ...(part.isError ? { status: 'error' } : {}),
          },
        },
      ];
  }
}

// ---------- Response ----------

async function* toEvents(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  /** Content block index -> tool call. */
  const calls = new Map<unknown, { index: number; hasArguments: boolean }>();
  let finished = false;
  for await (const message of eventStreamMessages(body)) {
    const event = eventOf(message);
    switch (message.headers[':event-type']) {
      case 'contentBlockStart': {
        const start = isRecord(event.start) ? event.start : {};
        if (!isRecord(start.toolUse)) break;
        const index = calls.size;
        calls.set(event.contentBlockIndex, { index, hasArguments: false });
        yield {
          type: 'tool_call_delta',
          index,
          id: String(start.toolUse.toolUseId),
          name: String(start.toolUse.name),
        };
        break;
      }
      case 'contentBlockDelta': {
        const delta = isRecord(event.delta) ? event.delta : {};
        if (typeof delta.text === 'string' && delta.text) {
          yield { type: 'text_delta', text: delta.text };
        } else if (isRecord(delta.reasoningContent)) {
          const { text } = delta.reasoningContent;
          if (typeof text === 'string' && text) yield { type: 'reasoning_delta', text };
        } else if (isRecord(delta.toolUse)) {
          const call = calls.get(event.contentBlockIndex);
          const { input } = delta.toolUse;
          if (!call || typeof input !== 'string' || !input) break;
          call.hasArguments = true;
          yield { type: 'tool_call_delta', index: call.index, argumentsDelta: input };
        }
        break;
      }
      case 'contentBlockStop': {
        // The other dialects expect an object, also for a tool without parameters.
        const call = calls.get(event.contentBlockIndex);
        if (!call || call.hasArguments) break;
        call.hasArguments = true;
        yield { type: 'tool_call_delta', index: call.index, argumentsDelta: '{}' };
        break;
      }
      case 'messageStop':
        yield { type: 'finish', reason: toFinishReason(event.stopReason) };
        finished = true;
        break;
      case 'metadata': {
        // Comes after the end of the message.
        const usage = normalizeBedrockUsage(event.usage);
        if (usage) yield { type: 'usage', usage };
        break;
      }
      default:
    }
  }
  if (!finished) throw endedEarly();
}

/** Throws for the messages that report a failure. */
function eventOf({ headers, payload }: EventStreamMessage): Record<string, unknown> {
  if (headers[':message-type'] === 'event') {
    const event = parseJson(payload.toString('utf8'));
    if (!isRecord(event)) throw malformed('event is not an object');
    return event;
  }
  const name = headers[':exception-type'] ?? headers[':error-code'] ?? '';
  const detail = `error inside stream ${/^[a-zA-Z0-9_.-]{1,64}$/.test(name) ? name : ''}`.trim();
  if (name === 'throttlingException') {
    throw new UpstreamError('upstream_error', 'The model provider is temporarily at capacity.', {
      attemptResult: 'rate_limited',
      detail,
    });
  }
  if (name === 'validationException') {
    throw new UpstreamError(
      'invalid_request',
      'The model provider rejected the request as invalid.',
      { failover: false, detail },
    );
  }
  throw new UpstreamError('upstream_error', 'The model provider returned an error.', { detail });
}

function toFinishReason(value: unknown): FinishReason {
  switch (value) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'guardrail_intervened':
    case 'content_filtered':
      return 'content_filter';
    case 'malformed_model_output':
    case 'malformed_tool_use':
      throw new UpstreamError('upstream_error', 'The model provider returned an error.', {
        detail: `stop reason ${value}`,
      });
    default:
      return 'stop';
  }
}

/** `inputTokens` leaves out cache reads and writes; reasoning is not reported separately. */
export function normalizeBedrockUsage(raw: unknown): NormalizedUsage | null {
  if (!isRecord(raw)) return null;
  const input = count(raw.inputTokens);
  const output = count(raw.outputTokens);
  if (input === null || output === null) return null;
  return {
    ...emptyUsage('provider'),
    inputTokens: input,
    cachedInputTokens: count(raw.cacheReadInputTokens) ?? 0,
    cacheWriteTokens: count(raw.cacheWriteInputTokens) ?? 0,
    outputTokens: output,
    requests: 1,
  };
}
