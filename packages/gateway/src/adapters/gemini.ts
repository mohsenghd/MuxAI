// Gemini API, generateContent. Google calls this API legacy but supported; new features go to its
// Interactions API. Shapes checked 2026-12-23 against
//   https://aistudio.google.com/api-reference/generate-content/stream-generate-content
//   https://aistudio.google.com/api-reference/caching (Content, Part, Tool, ToolConfig)
//   https://aistudio.google.com/docs/thought-signatures.md?generate-content=true
//   https://aistudio.google.com/docs/api-errors.md?generate-content=true
// Base URL: https://generativelanguage.googleapis.com/v1beta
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
import { geminiSpeech } from './gemini-speech.ts';
import { forwards } from './ignored.ts';

/**
 * Documented value for calls whose signature is not available. The other dialects have no field for
 * the original one, so it cannot make the round trip through the customer.
 */
const NO_SIGNATURE = 'skip_thought_signature_validator';

export function createGeminiAdapter(config: HttpAdapterConfig): ProviderAdapter {
  return {
    kind: 'gemini',
    chat: (req, ctx) =>
      geminiChat(req, ctx, config, {
        kind: 'gemini',
        path: modelPath(ctx),
        headersFor,
      }),
    media: (req, ctx) => geminiSpeech(req, ctx, config, headersFor),
    healthCheck: (ctx) => checkHealth(ctx, config, '/models', headersFor),
  };
}

/** The key goes into a header, never into the URL. */
function headersFor(ctx: UpstreamContext): Record<string, string> {
  const apiKey = apiKeyOf(ctx);
  return apiKey ? { 'x-goog-api-key': apiKey } : {};
}

const modelPath = (ctx: UpstreamContext): string =>
  `/models/${encodeURIComponent(ctx.upstreamModel.replace(/^models\//, ''))}`;

/** The Gemini API and Vertex AI differ in address and authentication only. */
export interface GeminiVariant {
  kind: 'gemini' | 'vertex';
  /** The model, below the base URL. */
  path: string;
  headersFor(ctx: UpstreamContext): Record<string, string> | Promise<Record<string, string>>;
}

export async function* geminiChat(
  req: CanonicalChatRequest,
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
  { kind, path, headersFor }: GeminiVariant,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const call = openCall(ctx, config);
  try {
    const body = toBody(req, ctx, kind);
    const response = await call.send(`${path}:streamGenerateContent?alt=sse`, async () =>
      jsonPost(await headersFor(ctx), body),
    );
    if (!response.body) throw malformed('empty response body');
    yield* toEvents(response.body, ctx.requestId);
  } catch (error) {
    yield { type: 'error', error: classify(error, call.deadline) };
  }
}

// ---------- Request ----------

type Part = Record<string, unknown>;

function toBody(
  req: CanonicalChatRequest,
  ctx: UpstreamContext,
  kind: GeminiVariant['kind'],
): Record<string, unknown> {
  const route = { providerKind: kind, options: ctx.options };
  const system: string[] = [];
  const contents: { role: 'user' | 'model'; parts: Part[] }[] = [];
  /** Results name the function; the canonical form only has the call ID. */
  const names = new Map<string, string>();
  for (const message of req.messages) {
    const parts: CanonicalContentPart[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content;
    if (message.role === 'system') {
      system.push(...parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])));
      continue;
    }
    for (const part of parts) if (part.type === 'tool_call') names.set(part.id, part.name);
    const converted = parts.flatMap((part) => toPart(part, names));
    if (converted.length === 0) continue;
    const firstCall = converted.find((part) => 'functionCall' in part);
    if (firstCall) firstCall.thoughtSignature = NO_SIGNATURE;
    const role = message.role === 'assistant' ? 'model' : 'user';
    const last = contents.at(-1);
    // All results of parallel calls belong into the turn after the calls.
    if (last?.role === role && message.role === 'tool') last.parts.push(...converted);
    else contents.push({ role, parts: converted });
  }

  const config: Record<string, unknown> = {};
  if (req.maxOutputTokens !== undefined) config.maxOutputTokens = req.maxOutputTokens;
  if (req.temperature !== undefined && forwards(req, route, 'temperature'))
    config.temperature = req.temperature;
  if (req.topP !== undefined && forwards(req, route, 'top_p')) config.topP = req.topP;
  if (req.stop) config.stopSequences = req.stop;
  if (req.seed !== undefined && forwards(req, route, 'seed')) config.seed = req.seed;
  if (req.frequencyPenalty !== undefined && forwards(req, route, 'frequency_penalty'))
    config.frequencyPenalty = req.frequencyPenalty;
  if (req.presencePenalty !== undefined && forwards(req, route, 'presence_penalty'))
    config.presencePenalty = req.presencePenalty;
  if (req.reasoningEffort !== undefined && forwards(req, route, 'reasoning_effort'))
    config.thinkingConfig = { thinkingLevel: req.reasoningEffort.toUpperCase() };
  if (req.responseFormat && req.responseFormat.type !== 'text') {
    config.responseMimeType = 'application/json';
    if (req.responseFormat.type === 'json_schema')
      config.responseJsonSchema = req.responseFormat.schema;
  }

  const body: Record<string, unknown> = { contents, generationConfig: config };
  if (system.length > 0) body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
  if (req.tools) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((tool) => ({
          name: tool.name,
          description: tool.description ?? tool.name, // required by this API
          parametersJsonSchema: tool.parameters,
        })),
      },
    ];
    const choice = req.toolChoice;
    if (choice !== undefined) {
      body.toolConfig = {
        functionCallingConfig:
          typeof choice === 'object'
            ? { mode: 'ANY', allowedFunctionNames: [choice.name] }
            : { mode: { auto: 'AUTO', none: 'NONE', required: 'ANY' }[choice] },
      };
    }
  }
  return body;
}

function toPart(part: CanonicalContentPart, names: ReadonlyMap<string, string>): Part[] {
  switch (part.type) {
    case 'text':
      return part.text === '' ? [] : [{ text: part.text }];
    case 'image':
      if (!part.base64) {
        throw notOffered(
          'Image URLs are not supported for this model; send the image as base64 data.',
          'image URL',
        );
      }
      return [{ inlineData: { mimeType: part.mediaType ?? 'image/png', data: part.base64 } }];
    case 'file':
      if (part.text === undefined) {
        throw notOffered('File input is not supported for this model.', 'file without text');
      }
      return [{ text: `${part.name ? `[${part.name}]\n` : ''}${part.text}` }];
    case 'tool_call':
      return [{ functionCall: { name: part.name, args: toArgumentsObject(part.arguments) } }];
    case 'tool_result': {
      const name = names.get(part.toolCallId);
      if (name === undefined) {
        throw new UpstreamError(
          'invalid_request',
          'A tool result does not belong to any tool call in the conversation.',
          { reachedProvider: false, failover: false },
        );
      }
      return [
        {
          functionResponse: {
            name,
            response: part.isError ? { error: part.content } : { result: part.content },
          },
        },
      ];
    }
  }
}

// ---------- Response ----------

async function* toEvents(
  body: AsyncIterable<Uint8Array>,
  requestId: string,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  let calls = 0;
  let finished = false;
  for await (const data of sseMessages(body)) {
    const chunk = parseJson(data);
    if (!isRecord(chunk)) throw malformed('chunk is not an object');
    if (chunk.error) {
      throw new UpstreamError('upstream_error', 'The model provider returned an error.', {
        detail: ['error inside stream', upstreamCode(data)].filter(Boolean).join(' '),
      });
    }
    const candidate: unknown = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
    if (isRecord(candidate)) {
      const content = isRecord(candidate.content) ? candidate.content : {};
      for (const part of Array.isArray(content.parts) ? (content.parts as unknown[]) : []) {
        if (!isRecord(part)) continue;
        if (typeof part.text === 'string' && part.text) {
          yield { type: part.thought === true ? 'reasoning_delta' : 'text_delta', text: part.text };
        }
        if (isRecord(part.functionCall)) {
          const { id, name, args } = part.functionCall;
          yield {
            type: 'tool_call_delta',
            index: calls,
            id: typeof id === 'string' && id ? id : `call_${requestId}_${calls}`,
            name: String(name),
            argumentsDelta: JSON.stringify(args ?? {}),
          };
          calls += 1;
        }
      }
      const reason = toFinishReason(candidate.finishReason, calls > 0);
      if (reason && !finished) {
        finished = true;
        yield { type: 'finish', reason };
      }
    } else if (isRecord(chunk.promptFeedback) && chunk.promptFeedback.blockReason && !finished) {
      finished = true;
      yield { type: 'finish', reason: 'content_filter' };
    }
    // Every chunk carries a running total; only the one at the end is complete.
    const usage = finished ? normalizeGeminiUsage(chunk.usageMetadata) : null;
    if (usage) yield { type: 'usage', usage };
  }
  if (!finished) throw endedEarly();
}

function toFinishReason(value: unknown, calledTools: boolean): FinishReason | null {
  switch (value) {
    case null:
    case undefined:
    case '':
    case 'FINISH_REASON_UNSPECIFIED':
      return null;
    case 'MAX_TOKENS':
    case 'CONTINUATION': // Vertex AI: the limit of one response was reached.
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'MODEL_ARMOR': // Vertex AI
      return 'content_filter';
    case 'OTHER':
    case 'MALFORMED_FUNCTION_CALL':
    case 'MALFORMED_RESPONSE':
    case 'UNEXPECTED_TOOL_CALL':
    case 'TOO_MANY_TOOL_CALLS':
    case 'MISSING_THOUGHT_SIGNATURE':
      throw new UpstreamError('upstream_error', 'The model provider returned an error.', {
        detail: `finish reason ${value}`,
      });
    default:
      return calledTools ? 'tool_calls' : 'stop';
  }
}

/**
 * `promptTokenCount` includes cached tokens; tool-use prompts and thoughts are counted beside the
 * prompt and the candidates.
 */
export function normalizeGeminiUsage(raw: unknown): NormalizedUsage | null {
  if (!isRecord(raw)) return null;
  const prompt = count(raw.promptTokenCount);
  if (prompt === null) return null;
  const cached = Math.min(count(raw.cachedContentTokenCount) ?? 0, prompt);
  const thoughts = count(raw.thoughtsTokenCount) ?? 0;
  return {
    ...emptyUsage('provider'),
    inputTokens: prompt - cached + (count(raw.toolUsePromptTokenCount) ?? 0),
    cachedInputTokens: cached,
    outputTokens: (count(raw.candidatesTokenCount) ?? 0) + thoughts,
    reasoningTokens: thoughts,
    requests: 1,
  };
}
