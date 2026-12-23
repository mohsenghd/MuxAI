// Shared transport for providers that speak the OpenAI Chat Completions protocol. Provider
// presets (base URLs, option defaults) are configuration, not code in this file.
import { createParser } from 'eventsource-parser';
import type { EventSourceMessage } from 'eventsource-parser';
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalEmbeddingRequest,
  CanonicalEmbeddingResult,
  CanonicalStreamEvent,
  FinishReason,
  NormalizedUsage,
  ProviderAdapter,
  ProviderKind,
  UpstreamContext,
} from '@muxai/contracts';
import { emptyUsage } from '@muxai/contracts';
import { assertUpstreamAllowed } from '../destination.ts';
import type { GatewayMode, HostLookup } from '../destination.ts';
import { UpstreamError } from '../errors.ts';

export interface OpenAiCompatibleConfig {
  mode: GatewayMode;
  kind?: ProviderKind;
  /** Test seam for DNS. */
  lookup?: HostLookup;
}

const MAX_ERROR_BODY = 16 * 1024;
const MAX_JSON_BODY = 16 * 1024 * 1024;
const MAX_EMBEDDING_BODY = 128 * 1024 * 1024;
const MAX_SSE_BUFFER = 4 * 1024 * 1024;

/**
 * Route/provider options understood here:
 * - `maxTokensParam`: 'max_tokens' (default) | 'max_completion_tokens'
 * - `includeUsage`: false for servers that reject `stream_options`
 * - `requiresApiKey`: false for local servers without authentication
 * - `omitParameters`: optional request parameters the server does not support
 */
export function createOpenAiCompatibleAdapter(config: OpenAiCompatibleConfig): ProviderAdapter {
  const kind = config.kind ?? 'openai_compatible';
  return {
    kind,
    chat: (req, ctx) => chat(req, ctx, config),
    embed: (req, ctx) => embed(req, ctx, config),
    healthCheck: (ctx) => healthCheck(ctx, config),
  };
}

function headersFor(ctx: UpstreamContext): Record<string, string> {
  const apiKey = ctx.credentials.apiKey;
  if (!apiKey && ctx.options.requiresApiKey !== false) {
    throw new UpstreamError(
      'provider_not_configured',
      'The provider for this model is not configured.',
      {
        reachedProvider: false,
        affectsHealth: false,
        detail: 'missing apiKey credential',
      },
    );
  }
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

async function endpoint(
  ctx: UpstreamContext,
  path: string,
  config: OpenAiCompatibleConfig,
): Promise<string> {
  try {
    const url = await assertUpstreamAllowed(ctx.baseUrl, config.mode, config.lookup);
    return `${url.href.replace(/\/+$/, '')}${path}`;
  } catch (error) {
    throw new UpstreamError('upstream_error', 'The model provider could not be reached.', {
      reachedProvider: false,
      detail: error instanceof Error ? error.message : 'destination rejected',
    });
  }
}

async function* chat(
  req: CanonicalChatRequest,
  ctx: UpstreamContext,
  config: OpenAiCompatibleConfig,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const deadline = AbortSignal.timeout(ctx.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
  try {
    const headers = headersFor(ctx);
    const url = await endpoint(ctx, '/chat/completions', config);
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(toUpstreamBody(req, ctx)),
      redirect: 'manual',
      signal,
    });
    if (!response.ok) throw await errorFromResponse(response);
    if (!response.body) throw malformed('empty response body');

    const type = response.headers.get('content-type') ?? '';
    if (type.includes('application/json')) {
      // Some compatible servers ignore `stream: true`.
      yield* eventsFromCompletion(parseJson(await readLimited(response, MAX_JSON_BODY)));
      return;
    }
    yield* eventsFromSse(response.body);
  } catch (error) {
    yield { type: 'error', error: classify(error, deadline) };
  }
}

/**
 * `POST /embeddings`. Shape checked 2026-12-23 against
 * https://developers.openai.com/api/reference/resources/embeddings/methods/create/
 */
async function embed(
  req: CanonicalEmbeddingRequest,
  ctx: UpstreamContext,
  config: OpenAiCompatibleConfig,
): Promise<CanonicalEmbeddingResult> {
  const deadline = AbortSignal.timeout(ctx.timeoutMs);
  try {
    const headers = headersFor(ctx);
    const response = await fetch(await endpoint(ctx, '/embeddings', config), {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model: ctx.upstreamModel,
        input: req.input,
        encoding_format: 'float',
        ...(req.dimensions === undefined ? {} : { dimensions: req.dimensions }),
      }),
      redirect: 'manual',
      signal: ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline,
    });
    if (!response.ok) throw await errorFromResponse(response);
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
    throw classify(error, deadline);
  }
}

function malformed(detail: string): UpstreamError {
  return new UpstreamError('upstream_error', 'The model provider returned an invalid response.', {
    detail,
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw malformed('invalid JSON from upstream');
  }
}

/** Failures where the connection was provably never established. */
const NOT_REACHED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function classify(error: unknown, deadline: AbortSignal): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (deadline.aborted) {
    return new UpstreamError('upstream_timeout', 'The model provider did not respond in time.', {
      attemptResult: 'timeout',
      detail: 'total timeout',
    });
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new UpstreamError('upstream_error', 'The request was cancelled.', {
      attemptResult: 'aborted',
      failover: false,
    });
  }
  const cause =
    error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  const code =
    typeof cause?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(cause.code)
      ? cause.code
      : 'unknown';
  return new UpstreamError('upstream_error', 'The model provider could not be reached.', {
    reachedProvider: !NOT_REACHED.has(code),
    detail: `network error: ${code}`,
  });
}

/** Reads at most `limit` bytes; anything beyond is dropped and the connection released. */
async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return '';
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    text += decoder.decode(chunk, { stream: true });
    if (size >= limit) break;
  }
  return text;
}

async function errorFromResponse(response: Response): Promise<UpstreamError> {
  const { status } = response;
  const body = await readLimited(response, MAX_ERROR_BODY).catch(() => '');
  // Provider messages can echo keys, organization IDs or prompt text: keep only the short
  // machine-readable code.
  const detail = [`HTTP ${status}`, upstreamCode(body)].filter(Boolean).join(' ');

  if (status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    return new UpstreamError('upstream_error', 'The model provider is temporarily at capacity.', {
      attemptResult: 'rate_limited',
      detail,
      ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterSeconds: Math.ceil(seconds) } : {}),
    });
  }
  if (status === 400 || status === 413 || status === 422) {
    // The request itself was refused; another supplier would not help.
    return new UpstreamError(
      'invalid_request',
      'The model provider rejected the request as invalid.',
      {
        failover: false,
        detail,
      },
    );
  }
  if (status === 408 || status === 504) {
    return new UpstreamError('upstream_timeout', 'The model provider did not respond in time.', {
      attemptResult: 'timeout',
      detail,
    });
  }
  return new UpstreamError('upstream_error', 'The model provider returned an error.', { detail });
}

function upstreamCode(body: string): string {
  try {
    const error = (JSON.parse(body) as { error?: { code?: unknown; type?: unknown } }).error;
    const code = error?.code ?? error?.type;
    return typeof code === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(code) ? code : '';
  } catch {
    return '';
  }
}

// ---------- Request ----------

const OPTIONAL_PARAMETERS: readonly [string, (req: CanonicalChatRequest) => unknown][] = [
  ['seed', (req) => req.seed],
  ['frequency_penalty', (req) => req.frequencyPenalty],
  ['presence_penalty', (req) => req.presencePenalty],
  // Only meaningful, and only accepted, together with tools.
  ['parallel_tool_calls', (req) => (req.tools ? req.parallelToolCalls : undefined)],
  ['reasoning_effort', (req) => req.reasoningEffort],
];

function omittedParameters(options: Record<string, unknown>): Set<unknown> {
  return new Set(
    Array.isArray(options.omitParameters) ? (options.omitParameters as unknown[]) : [],
  );
}

/** Optional parameters of this request that the route serving it does not forward. */
export function ignoredByRoute(
  req: CanonicalChatRequest,
  route: { providerKind: ProviderKind; options: Record<string, unknown> },
): string[] {
  const omitted = omittedParameters(route.options);
  return OPTIONAL_PARAMETERS.filter(
    ([name, read]) =>
      read(req) !== undefined && (route.providerKind === 'demo' || omitted.has(name)),
  ).map(([name]) => name);
}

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
      body.tool_choice =
        typeof req.toolChoice === 'string'
          ? req.toolChoice
          : { type: 'function', function: { name: req.toolChoice.name } };
    }
  }
  if (req.responseFormat) {
    const format = req.responseFormat;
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
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.topP !== undefined) body.top_p = req.topP;
  if (req.stop) body.stop = req.stop;
  const omitted = omittedParameters(ctx.options);
  for (const [name, read] of OPTIONAL_PARAMETERS) {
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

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
  const cached = Math.min(count(promptDetails.cached_tokens) ?? 0, prompt);
  const written = Math.min(count(promptDetails.cache_write_tokens) ?? 0, prompt - cached);
  return {
    inputTokens: prompt - cached - written,
    cachedInputTokens: cached,
    cacheWriteTokens: written,
    outputTokens: completion,
    reasoningTokens: Math.min(count(completionDetails.reasoning_tokens) ?? 0, completion),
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
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const queue: EventSourceMessage[] = [];
  let overflow = false;
  const parser = createParser({
    onEvent: (event) => queue.push(event),
    onError: (error) => {
      if (error.type === 'max-buffer-size-exceeded') overflow = true;
    },
    maxBufferSize: MAX_SSE_BUFFER,
  });
  const decoder = new TextDecoder();
  let finished = false;

  for await (const bytes of body) {
    parser.feed(decoder.decode(bytes, { stream: true }));
    if (overflow) throw malformed('SSE event too large');
    for (let event = queue.shift(); event; event = queue.shift()) {
      if (event.data === '[DONE]') return;
      for (const canonical of eventsFromChunk(parseJson(event.data))) {
        if (canonical.type === 'finish') finished = true;
        yield canonical;
      }
    }
  }
  if (!finished) {
    throw new UpstreamError(
      'upstream_error',
      'The model provider ended the response unexpectedly.',
      {
        detail: 'stream closed before a finish reason',
      },
    );
  }
}

function* eventsFromChunk(chunk: unknown): Generator<CanonicalStreamEvent, void, undefined> {
  if (!isRecord(chunk)) throw malformed('chunk is not an object');
  if (chunk.error) {
    throw new UpstreamError('upstream_error', 'The model provider returned an error.', {
      detail: ['error inside stream', upstreamCode(JSON.stringify(chunk))]
        .filter(Boolean)
        .join(' '),
    });
  }
  const usage = normalizeOpenAiUsage(chunk.usage);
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
  if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
    yield { type: 'reasoning_delta', text: message.reasoning_content };
  }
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
      ...(typeof fn.arguments === 'string' ? { argumentsDelta: fn.arguments } : {}),
    };
  }
}

function* eventsFromCompletion(body: unknown): Generator<CanonicalStreamEvent, void, undefined> {
  if (!isRecord(body)) throw malformed('completion is not an object');
  const choice: unknown = Array.isArray(body.choices) ? body.choices[0] : undefined;
  if (body.error || !isRecord(choice) || !isRecord(choice.message)) {
    throw malformed(
      ['completion without a choice', upstreamCode(JSON.stringify(body))].filter(Boolean).join(' '),
    );
  }
  yield* eventsFromMessage(choice.message);
  const usage = normalizeOpenAiUsage(body.usage);
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: toFinishReason(choice.finish_reason) ?? 'stop' };
}

// ---------- Health ----------

/** `GET /models`: authenticated, free of charge, part of the same protocol. */
async function healthCheck(
  ctx: UpstreamContext,
  config: OpenAiCompatibleConfig,
): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(ctx.timeoutMs);
  const latency = (): number => Math.round(performance.now() - startedAt);
  try {
    const response = await fetch(await endpoint(ctx, '/models', config), {
      headers: headersFor(ctx),
      redirect: 'manual',
      signal: ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline,
    });
    await response.body?.cancel();
    return response.ok
      ? { ok: true, latencyMs: latency() }
      : { ok: false, latencyMs: latency(), detail: `HTTP ${response.status}` };
  } catch (error) {
    const failure = classify(error, deadline);
    return { ok: false, latencyMs: latency(), detail: failure.detail ?? failure.code };
  }
}
