// Shared transport for providers that speak the OpenAI Chat Completions protocol. Provider
// presets (base URLs, option defaults) are data in `provider-matrix.ts`, not code in this file.
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalEmbeddingRequest,
  CanonicalEmbeddingResult,
  CanonicalStreamEvent,
  FinishReason,
  NormalizedUsage,
  ProviderAdapter,
  UpstreamContext,
} from '@muxai/contracts';
import { emptyUsage } from '@muxai/contracts';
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
  MAX_JSON_BODY,
  notOffered,
  openCall,
  parseJson,
  readLimited,
  sseMessages,
  upstreamCode,
} from './http.ts';
import type { HttpAdapterConfig } from './http.ts';
import { omittedParameters, OPENAI_OPTIONAL_PARAMETERS, SAMPLING_PARAMETERS } from './ignored.ts';
import { openAiMedia } from './openai-media.ts';

/** What differs between sellers of this protocol and is fixed in code, never set by an operator. */
export interface OpenAiAdapterConfig extends HttpAdapterConfig {
  /** Below the base address; default `/chat/completions`. */
  chatPath?: string;
  headers?: (ctx: UpstreamContext) => Record<string, string>;
  /** Default `normalizeOpenAiUsage`. */
  readUsage?: (raw: unknown) => NormalizedUsage | null;
}

const MAX_EMBEDDING_BODY = 128 * 1024 * 1024;

/**
 * Route/provider options understood here:
 * - `maxTokensParam`: 'max_tokens' (default) | 'max_completion_tokens'
 * - `includeUsage`: false for servers that reject `stream_options`
 * - `requiresApiKey`: false for local servers without authentication
 * - `healthPath`: authenticated free GET, default '/models'
 * - `omitParameters`: optional request parameters the server does not support
 * - `jsonSchema`: false for servers without JSON schema output; such requests are refused, because
 *   dropping the schema would answer with something else than what was asked for
 * - `toolChoice`: 'auto_only' for servers that take no other value, 'not_forced' for servers that
 *   take auto and none; other requests are refused
 * - `maxStopSequences`: requests with more are refused
 *
 * Azure OpenAI (v1 API) differs in its key header only; the model name is the deployment name.
 */
export function createOpenAiCompatibleAdapter(config: OpenAiAdapterConfig): ProviderAdapter {
  const kind = config.kind ?? 'openai_compatible';
  return {
    kind,
    chat: (req, ctx) => chat(req, ctx, config),
    embed: (req, ctx) => embed(req, ctx, config),
    // The aggregators and other vendors have media APIs of their own.
    ...(kind === 'openai' || kind === 'openai_compatible'
      ? { media: (req, ctx) => openAiMedia(req, ctx, config, headersFor) }
      : {}),
    healthCheck: (ctx) =>
      checkHealth(
        ctx,
        config,
        typeof ctx.options.healthPath === 'string' ? ctx.options.healthPath : '/models',
        authOf(config),
      ),
  };
}

function headersFor(ctx: UpstreamContext): Record<string, string> {
  const apiKey = apiKeyOf(ctx);
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}
function azureHeadersFor(ctx: UpstreamContext): Record<string, string> {
  const apiKey = apiKeyOf(ctx);
  return apiKey ? { 'api-key': apiKey } : {};
}
const authOf = (config: OpenAiAdapterConfig): typeof headersFor =>
  config.headers ?? (config.kind === 'azure_openai' ? azureHeadersFor : headersFor);

async function* chat(
  req: CanonicalChatRequest,
  ctx: UpstreamContext,
  config: OpenAiAdapterConfig,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const call = openCall(ctx, config);
  try {
    const response = await call.send(
      config.chatPath ?? '/chat/completions',
      jsonPost({ ...authOf(config)(ctx), accept: 'text/event-stream' }, toUpstreamBody(req, ctx)),
    );
    if (!response.body) throw malformed('empty response body');

    const type = response.headers.get('content-type') ?? '';
    if (type.includes('application/json')) {
      // Some compatible servers ignore `stream: true`.
      yield* eventsFromCompletion(parseJson(await readLimited(response, MAX_JSON_BODY)), config);
      return;
    }
    yield* eventsFromSse(response.body, config);
  } catch (error) {
    yield { type: 'error', error: classify(error, call) };
  }
}

/**
 * `POST /embeddings`. Shape checked 2026-12-23 against
 * https://developers.openai.com/api/reference/resources/embeddings/methods/create/
 */
async function embed(
  req: CanonicalEmbeddingRequest,
  ctx: UpstreamContext,
  config: OpenAiAdapterConfig,
): Promise<CanonicalEmbeddingResult> {
  const call = openCall(ctx, config);
  try {
    const response = await call.send(
      '/embeddings',
      jsonPost(authOf(config)(ctx), {
        model: ctx.upstreamModel,
        input: req.input,
        encoding_format: 'float',
        ...(req.dimensions === undefined ? {} : { dimensions: req.dimensions }),
      }),
    );
    const body = parseJson(await readLimited(response, MAX_EMBEDDING_BODY));
    if (!isRecord(body) || !Array.isArray(body.data))
      throw malformed('embedding response without data');
    const embeddings: number[][] = [];
    for (const [position, item] of (body.data as unknown[]).entries()) {
      const vector = isRecord(item) ? item.embedding : null;
      if (
        !Array.isArray(vector) ||
        vector.length === 0 ||
        !vector.every((v) => typeof v === 'number')
      ) {
        throw malformed('embedding is not a number array');
      }
      embeddings[(isRecord(item) ? count(item.index) : null) ?? position] = vector as number[];
    }
    if (embeddings.length !== req.input.length || embeddings.includes(undefined as never)) {
      throw malformed('embedding count does not match the input');
    }
    const usage = isRecord(body.usage)
      ? normalizeOpenAiUsage({ completion_tokens: 0, ...body.usage })
      : null;
    return { embeddings, usage: usage ?? emptyUsage('unknown') };
  } catch (error) {
    throw classify(error, call);
  }
}

// ---------- Request ----------

function toUpstreamBody(req: CanonicalChatRequest, ctx: UpstreamContext): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: ctx.upstreamModel,
    messages: req.messages.flatMap(toUpstreamMessages),
    stream: true,
  };
  if (ctx.options.includeUsage !== false) body.stream_options = { include_usage: true };
  if (req.tools) {
    body.tools = req.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        parameters: tool.parameters,
        ...(tool.strict === undefined ? {} : { strict: tool.strict }),
      },
    }));
    if (req.toolChoice !== undefined) {
      const { toolChoice } = req;
      const refused =
        (ctx.options.toolChoice === 'auto_only' && toolChoice !== 'auto') ||
        (ctx.options.toolChoice === 'not_forced' && toolChoice !== 'auto' && toolChoice !== 'none');
      if (refused) {
        throw notOffered(
          'This model chooses its tools itself; this tool_choice is not supported.',
          'tool_choice not supported',
        );
      }
      body.tool_choice =
        typeof req.toolChoice === 'string'
          ? req.toolChoice
          : { type: 'function', function: { name: req.toolChoice.name } };
    }
  }
  if (req.responseFormat) {
    const format = req.responseFormat;
    if (format.type === 'json_schema' && ctx.options.jsonSchema === false) {
      throw notOffered(
        'JSON schema output is not supported for this model; use JSON mode instead.',
        'no JSON schema output',
      );
    }
    body.response_format =
      format.type === 'json_schema'
        ? {
            type: 'json_schema',
            json_schema: {
              name: format.name ?? 'response',
              schema: format.schema,
              ...(format.strict === undefined ? {} : { strict: format.strict }),
            },
          }
        : { type: format.type };
  }
  if (req.stop) {
    const most = ctx.options.maxStopSequences;
    if (typeof most === 'number' && req.stop.length > most) {
      throw notOffered(
        `This model takes at most ${most} stop sequence${most === 1 ? '' : 's'}.`,
        `at most ${most} stop sequences`,
      );
    }
    body.stop = req.stop;
  }
  const omitted = omittedParameters(ctx.options);
  for (const [name, read] of [...SAMPLING_PARAMETERS, ...OPENAI_OPTIONAL_PARAMETERS]) {
    const value = read(req);
    if (value !== undefined && !omitted.has(name)) body[name] = value;
  }
  if (req.maxOutputTokens !== undefined) {
    const param =
      ctx.options.maxTokensParam === 'max_completion_tokens'
        ? 'max_completion_tokens'
        : 'max_tokens';
    body[param] = req.maxOutputTokens;
  }
  return body;
}

function toUpstreamMessages(
  message: CanonicalChatRequest['messages'][number],
): Record<string, unknown>[] {
  const name = message.name === undefined ? {} : { name: message.name };
  if (typeof message.content === 'string')
    return [{ role: message.role, content: message.content, ...name }];

  // Every tool result is its own message in this protocol.
  const results = message.content.filter((p) => p.type === 'tool_result');
  const out: Record<string, unknown>[] = results.map((part) => ({
    role: 'tool',
    tool_call_id: part.toolCallId,
    content: part.content,
  }));
  const calls = message.content.filter((p) => p.type === 'tool_call');
  const content = message.content.flatMap(toUpstreamPart);
  if (content.length > 0 || calls.length > 0) {
    out.push({
      role: message.role,
      content: content.length > 0 ? content : null,
      ...(calls.length > 0
        ? {
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          }
        : {}),
      ...name,
    });
  }
  return out;
}

function toUpstreamPart(part: CanonicalContentPart): Record<string, unknown>[] {
  switch (part.type) {
    case 'text':
      return [{ type: 'text', text: part.text }];
    case 'image': {
      const url = part.base64
        ? `data:${part.mediaType ?? 'image/png'};base64,${part.base64}`
        : part.url;
      return url ? [{ type: 'image_url', image_url: { url } }] : [];
    }
    case 'file':
      if (part.text === undefined) {
        throw new UpstreamError(
          'capability_unsupported',
          'File input is not supported for this model.',
          {
            reachedProvider: false,
            failover: false,
          },
        );
      }
      return [{ type: 'text', text: `${part.name ? `[${part.name}]\n` : ''}${part.text}` }];
    case 'tool_call':
    case 'tool_result':
      return [];
  }
}

// ---------- Response ----------

/**
 * OpenAI-style usage to non-overlapping categories. The prompt total includes cache reads and
 * cache writes; the completion total includes reasoning. Returns null when nothing usable was
 * reported, so that the caller estimates and flags instead of charging zero.
 * Source: https://developers.openai.com/api/docs/guides/prompt-caching/
 */
export function normalizeOpenAiUsage(raw: unknown): NormalizedUsage | null {
  if (!isRecord(raw)) return null;
  const prompt = count(raw.prompt_tokens);
  const completion = count(raw.completion_tokens);
  if (prompt === null || completion === null || prompt + completion === 0) return null;
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
  const completionDetails = isRecord(raw.completion_tokens_details)
    ? raw.completion_tokens_details
    : {};
  const reasoning = count(completionDetails.reasoning_tokens) ?? 0;
  // xAI reports reasoning beside the completion instead of inside it; its total gives that away.
  const beside = reasoning > 0 && count(raw.total_tokens) === prompt + completion + reasoning;
  const output = beside ? completion + reasoning : completion;
  // Moonshot documents the cached part in both places.
  const cached = Math.min(
    count(promptDetails.cached_tokens) ?? count(raw.cached_tokens) ?? 0,
    prompt,
  );
  // Alibaba's name for it: https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
  const creation =
    count(promptDetails.cache_write_tokens) ?? count(promptDetails.cache_creation_input_tokens);
  const written = Math.min(creation ?? 0, prompt - cached);
  return {
    inputTokens: prompt - cached - written,
    cachedInputTokens: cached,
    cacheWriteTokens: written,
    outputTokens: output,
    reasoningTokens: Math.min(reasoning, output),
    images: 0,
    audioSeconds: 0,
    videoSeconds: 0,
    requests: 1,
    source: 'provider',
  };
}

function toFinishReason(value: unknown): FinishReason | null {
  switch (value) {
    case null:
    case undefined:
    case '':
      return null;
    case 'model_length': // Mistral
    case 'model_context_window_exceeded': // Z.ai
      return 'length';
    case 'sensitive': // Z.ai
      return 'content_filter';
    case 'error': // Mistral, OpenRouter
    case 'aborted': // DeepSeek
    case 'network_error': // Z.ai
    case 'insufficient_system_resource': // DeepSeek
      return 'error';
    case 'length':
    case 'tool_calls':
    case 'content_filter':
      return value;
    case 'function_call':
      return 'tool_calls';
    default:
      return 'stop';
  }
}

async function* eventsFromSse(
  body: AsyncIterable<Uint8Array>,
  config: OpenAiAdapterConfig,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  let finished = false;
  for await (const data of sseMessages(body)) {
    if (data === '[DONE]') return;
    for (const event of eventsFromChunk(parseJson(data), config)) {
      if (event.type === 'finish') finished = true;
      yield event;
    }
  }
  if (!finished) throw endedEarly();
}

function* eventsFromChunk(
  chunk: unknown,
  config: OpenAiAdapterConfig,
): Generator<CanonicalStreamEvent, void, undefined> {
  if (!isRecord(chunk)) throw malformed('chunk is not an object');
  if (chunk.error) {
    const body = JSON.stringify(chunk);
    const error = new UpstreamError('upstream_error', 'The model provider returned an error.', {
      detail: ['error inside stream', upstreamCode(body)].filter(Boolean).join(' '),
    });
    throw config.readError?.({ status: null, headers: new Headers(), body }, error) ?? error;
  }
  const usage = (config.readUsage ?? normalizeOpenAiUsage)(chunk.usage);
  if (usage) yield { type: 'usage', usage };
  const choice: unknown = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  if (!isRecord(choice)) return;
  if (isRecord(choice.delta)) yield* eventsFromMessage(choice.delta);
  const reason = toFinishReason(choice.finish_reason);
  if (reason) yield { type: 'finish', reason };
}

function* eventsFromMessage(
  message: Record<string, unknown>,
): Generator<CanonicalStreamEvent, void, undefined> {
  // `reasoning` is OpenRouter's name for it.
  const reasoning = message.reasoning_content ?? message.reasoning;
  if (typeof reasoning === 'string' && reasoning)
    yield { type: 'reasoning_delta', text: reasoning };
  if (typeof message.content === 'string' && message.content)
    yield { type: 'text_delta', text: message.content };
  if (typeof message.refusal === 'string' && message.refusal)
    yield { type: 'text_delta', text: message.refusal };
  if (!Array.isArray(message.tool_calls)) return;
  for (const [position, call] of (message.tool_calls as unknown[]).entries()) {
    if (!isRecord(call)) continue;
    const fn = isRecord(call.function) ? call.function : {};
    yield {
      type: 'tool_call_delta',
      index: count(call.index) ?? position,
      ...(typeof call.id === 'string' && call.id ? { id: call.id } : {}),
      ...(typeof fn.name === 'string' && fn.name ? { name: fn.name } : {}),
      ...(typeof fn.arguments === 'string'
        ? { argumentsDelta: fn.arguments }
        : // Z.ai's reference types them as an object.
          isRecord(fn.arguments)
          ? { argumentsDelta: JSON.stringify(fn.arguments) }
          : {}),
    };
  }
}

function* eventsFromCompletion(
  body: unknown,
  config: OpenAiAdapterConfig,
): Generator<CanonicalStreamEvent, void, undefined> {
  if (!isRecord(body)) throw malformed('completion is not an object');
  const choice: unknown = Array.isArray(body.choices) ? body.choices[0] : undefined;
  if (body.error || !isRecord(choice) || !isRecord(choice.message)) {
    throw malformed(
      ['completion without a choice', upstreamCode(JSON.stringify(body))].filter(Boolean).join(' '),
    );
  }
  yield* eventsFromMessage(choice.message);
  const usage = (config.readUsage ?? normalizeOpenAiUsage)(body.usage);
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: toFinishReason(choice.finish_reason) ?? 'stop' };
}
