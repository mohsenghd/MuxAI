// Inbound Gemini generateContent dialect. Shapes checked 2026-12-23 against
//   https://aistudio.google.com/api-reference/generate-content/stream-generate-content
//   https://aistudio.google.com/api-reference/caching (Content, Part, Tool, ToolConfig, Schema)
//   https://aistudio.google.com/docs/api-errors.md?generate-content=true
//
// Refused with 400: built-in tools, `fileData`, `cachedContent`, more than one candidate, image or audio
// output. Without effect, named in the ignored-parameters header: `safetySettings`, `topK`,
// `thinkingConfig.thinkingBudget` and other unknown fields. Thoughts are counted but not returned, and thought
// signatures are dropped.
import { z } from 'zod';
import { emptyUsage, GatewayError } from '@muxai/contracts';
import { IdempotencyError } from '../errors.ts';
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalStreamEvent,
  CanonicalTool,
  FinishReason,
  GatewayErrorCode,
  ModelDescriptor,
  NormalizedUsage,
} from '@muxai/contracts';
import type { CollectedResponse, CollectedToolCall } from '../collector.ts';
import { invalid, parseBody, toArgumentsObject, unknownParameters } from './common.ts';

const record = z.record(z.string(), z.unknown());
const functionName = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'must be 1-64 letters, digits, underscores or dashes');
const part = z.looseObject({
  text: z.string().optional(),
  thought: z.boolean().optional(),
  inlineData: z.looseObject({ mimeType: z.string(), data: z.string() }).optional(),
  functionCall: z
    .looseObject({ name: functionName, id: z.string().optional(), args: record.nullish() })
    .optional(),
  functionResponse: z
    .looseObject({ name: functionName, id: z.string().optional(), response: record })
    .optional(),
});
const contentSchema = z.looseObject({
  role: z.enum(['user', 'model', 'function']).optional(),
  parts: z.array(part).min(1),
});

const generationConfig = z.looseObject({
  temperature: z.number().min(0).max(2).nullish(),
  topP: z.number().min(0).max(1).nullish(),
  maxOutputTokens: z.number().int().positive().nullish(),
  stopSequences: z.array(z.string().min(1)).max(5).nullish(),
  candidateCount: z.number().int().nullish(),
  seed: z.number().int().nullish(),
  presencePenalty: z.number().min(-2).max(2).nullish(),
  frequencyPenalty: z.number().min(-2).max(2).nullish(),
  responseMimeType: z.string().nullish(),
  responseSchema: record.nullish(),
  responseJsonSchema: record.nullish(),
  responseModalities: z.array(z.string()).nullish(),
  thinkingConfig: z.looseObject({ thinkingLevel: z.string().max(32).nullish() }).nullish(),
});

const schema = z.looseObject({
  contents: z.array(contentSchema).min(1),
  systemInstruction: z.looseObject({ parts: z.array(part) }).nullish(),
  tools: z
    .array(
      z.looseObject({
        functionDeclarations: z
          .array(
            z.looseObject({
              name: functionName,
              description: z.string().optional(),
              parameters: record.nullish(),
              parametersJsonSchema: record.nullish(),
            }),
          )
          .max(128)
          .optional(),
      }),
    )
    .nullish(),
  toolConfig: z
    .looseObject({
      functionCallingConfig: z
        .looseObject({
          mode: z.enum(['MODE_UNSPECIFIED', 'AUTO', 'ANY', 'NONE', 'VALIDATED']).optional(),
          allowedFunctionNames: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .nullish(),
  generationConfig: generationConfig.nullish(),
});
const UNDERSTOOD = new Set(Object.keys(schema.shape));
const UNDERSTOOD_CONFIG = new Set(Object.keys(generationConfig.shape));
const UNDERSTOOD_THINKING = new Set(['thinkingLevel']);

export interface ParsedGemini {
  request: CanonicalChatRequest;
  ignoredParameters: string[];
}

export function parseGeminiRequest(model: string, body: unknown, stream: boolean): ParsedGemini {
  const input = parseBody(schema, camelCased(body));
  if (input.cachedContent) {
    throw unsupported('Cached content is not supported.', 'cachedContent', 'cached_content');
  }
  const messages: CanonicalMessage[] = [];
  const system = (input.systemInstruction?.parts ?? [])
    .flatMap(({ text }) => text ?? [])
    .join('\n');
  if (system) messages.push({ role: 'system', content: system });

  const calls = new CallIds();
  input.contents.forEach((content, i) =>
    messages.push(...toMessages(content, calls, `contents[${i}]`)),
  );

  const request: CanonicalChatRequest = { model, messages, stream };
  const tools = (input.tools ?? []).flatMap((tool, i) => {
    const other = Object.keys(tool).find((key) => key !== 'functionDeclarations');
    if (other !== undefined) {
      throw unsupported(`Tool '${other}' is not supported.`, `tools[${i}].${other}`, 'tools');
    }
    return (tool.functionDeclarations ?? []).map((fn): CanonicalTool => ({
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      parameters:
        fn.parametersJsonSchema ??
        (fn.parameters ? toJsonSchema(fn.parameters) : { type: 'object', properties: {} }),
    }));
  });
  if (tools.length > 0) request.tools = tools;
  const calling = input.toolConfig?.functionCallingConfig;
  if (request.tools && calling?.mode) {
    const allowed = calling.allowedFunctionNames ?? [];
    if (allowed.some((name) => !tools.some((tool) => tool.name === name))) {
      throw invalid('An allowed function is not declared.', 'toolConfig.functionCallingConfig');
    }
    if (allowed.length > 1 && allowed.length < tools.length) {
      throw unsupported(
        'Name one allowed function or declare only the allowed ones.',
        'toolConfig.functionCallingConfig.allowedFunctionNames',
        'allowed_functions',
      );
    }
    if (calling.mode === 'NONE') request.toolChoice = 'none';
    else if (calling.mode === 'ANY') {
      request.toolChoice = allowed.length === 1 ? { name: allowed[0] as string } : 'required';
    } else request.toolChoice = 'auto';
  }

  const config = input.generationConfig ?? {};
  if ((config.candidateCount ?? 1) !== 1)
    throw invalid('Only one candidate is supported.', 'generationConfig.candidateCount');
  if (config.responseModalities?.some((modality) => modality.toUpperCase() !== 'TEXT')) {
    throw unsupported(
      'Only text output is supported.',
      'generationConfig.responseModalities',
      'response_modalities',
    );
  }
  const jsonSchema =
    config.responseJsonSchema ??
    (config.responseSchema ? toJsonSchema(config.responseSchema) : null);
  const type = config.responseMimeType ?? 'text/plain';
  if (type === 'application/json') {
    request.responseFormat = jsonSchema
      ? { type: 'json_schema', name: 'response', schema: jsonSchema }
      : { type: 'json_object' };
  } else if (type !== 'text/plain') {
    throw unsupported(
      `Output of type '${type.slice(0, 100)}' is not supported.`,
      'generationConfig.responseMimeType',
      'response_mime_type',
    );
  } else if (jsonSchema) {
    throw invalid(
      "A response schema needs the MIME type 'application/json'.",
      'generationConfig.responseMimeType',
    );
  }
  if (typeof config.maxOutputTokens === 'number') request.maxOutputTokens = config.maxOutputTokens;
  if (typeof config.temperature === 'number') request.temperature = config.temperature;
  if (typeof config.topP === 'number') request.topP = config.topP;
  if (config.stopSequences && config.stopSequences.length > 0) request.stop = config.stopSequences;
  if (typeof config.seed === 'number') request.seed = config.seed;
  if (typeof config.presencePenalty === 'number') request.presencePenalty = config.presencePenalty;
  if (typeof config.frequencyPenalty === 'number')
    request.frequencyPenalty = config.frequencyPenalty;
  const level = config.thinkingConfig?.thinkingLevel;
  if (level) request.reasoningEffort = level.toLowerCase();

  return {
    request,
    ignoredParameters: [
      ...unknownParameters(input, UNDERSTOOD),
      ...unknownParameters(config, UNDERSTOOD_CONFIG),
      ...unknownParameters(config.thinkingConfig ?? {}, UNDERSTOOD_THINKING, 'thinkingConfig.'),
    ],
  };
}

function unsupported(message: string, param: string, capability: string): GatewayError {
  return new GatewayError('capability_unsupported', message, { param, capability });
}

/** Google's servers accept both spellings of their field names; customer data stays untouched. */
const OPAQUE = new Set([
  'args',
  'response',
  'parameters',
  'parametersJsonSchema',
  'responseSchema',
  'responseJsonSchema',
]);
function camelCased(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelCased);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      const name = key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      return [name, OPAQUE.has(name) ? inner : camelCased(inner)];
    }),
  );
}

/** Calls may come without IDs: a result then belongs to the oldest unanswered call of that name. */
class CallIds {
  private next = 0;
  private readonly open: { id: string; name: string }[] = [];

  call(name: string, given: string | undefined): string {
    const id = given || `call_${this.next}`;
    this.next += 1;
    this.open.push({ id, name });
    return id;
  }
  result(name: string, given: string | undefined): string | null {
    const at = this.open.findIndex((call) => (given ? call.id === given : call.name === name));
    return at < 0 ? null : (this.open.splice(at, 1)[0]?.id ?? null);
  }
}

function toMessages(
  content: z.infer<typeof contentSchema>,
  calls: CallIds,
  at: string,
): CanonicalMessage[] {
  const results: CanonicalMessage[] = [];
  const parts: CanonicalContentPart[] = [];
  content.parts.forEach((value, i) => {
    const where = `${at}.parts[${i}]`;
    if (value.thought) return;
    if (value.text !== undefined) {
      if (value.text !== '') parts.push({ type: 'text', text: value.text });
    } else if (value.inlineData) {
      const { mimeType, data } = value.inlineData;
      if (!/^image\/[a-z0-9.+-]+$/.test(mimeType)) {
        throw unsupported('Only images are supported as inline data.', where, 'inline_data');
      }
      if (!/^[A-Za-z0-9+/=]+$/.test(data)) throw invalid('Image data is not valid base64.', where);
      parts.push({ type: 'image', base64: data, mediaType: mimeType });
    } else if (value.functionCall) {
      const { name, id, args } = value.functionCall;
      parts.push({
        type: 'tool_call',
        id: calls.call(name, id),
        name,
        arguments: JSON.stringify(args ?? {}),
      });
    } else if (value.functionResponse) {
      const { name, id, response } = value.functionResponse;
      const toolCallId = calls.result(name, id);
      if (toolCallId === null) {
        throw invalid('This function response does not answer any function call.', where);
      }
      results.push({
        role: 'tool',
        content: [{ type: 'tool_result', toolCallId, content: JSON.stringify(response) }],
      });
    } else {
      throw unsupported('This kind of part is not supported.', where, 'part');
    }
  });
  const role = content.role === 'model' ? 'assistant' : 'user';
  return parts.length > 0 ? [...results, { role, content: parts }] : results;
}

/** Google's `Schema` (upper-case types, `nullable`, limits as strings) to JSON Schema. */
function toJsonSchema(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    switch (key) {
      case 'type':
        if (typeof inner === 'string') out.type = inner.toLowerCase();
        break;
      case 'nullable':
      case 'propertyOrdering':
      case 'example':
        break;
      case 'properties':
        out.properties = Object.fromEntries(
          Object.entries(isRecord(inner) ? inner : {}).map(([name, property]) => [
            name,
            isRecord(property) ? toJsonSchema(property) : property,
          ]),
        );
        break;
      case 'items':
        out.items = isRecord(inner) ? toJsonSchema(inner) : inner;
        break;
      case 'anyOf':
        out.anyOf = Array.isArray(inner)
          ? inner.map((option: unknown) => (isRecord(option) ? toJsonSchema(option) : option))
          : inner;
        break;
      case 'maxItems':
      case 'minItems':
      case 'minLength':
      case 'maxLength':
      case 'minProperties':
      case 'maxProperties':
        out[key] = Number(inner);
        break;
      default:
        out[key] = inner;
    }
  }
  if (value.nullable === true && typeof out.type === 'string') out.type = [out.type, 'null'];
  return out;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------- Output ----------

export interface GeminiIdentity {
  id: string;
  model: string;
}

function toUsage(usage: NormalizedUsage): Record<string, number> {
  const prompt = usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens;
  return {
    promptTokenCount: prompt,
    cachedContentTokenCount: usage.cachedInputTokens,
    candidatesTokenCount: usage.outputTokens - usage.reasoningTokens,
    thoughtsTokenCount: usage.reasoningTokens,
    totalTokenCount: prompt + usage.outputTokens,
  };
}

const toFinishReason = (reason: FinishReason): string =>
  reason === 'length' ? 'MAX_TOKENS' : reason === 'content_filter' ? 'SAFETY' : 'STOP';

function envelope(
  identity: GeminiIdentity,
  parts: unknown[],
  end?: { reason: FinishReason; usage: NormalizedUsage },
): Record<string, unknown> {
  return {
    candidates: [
      {
        content: { parts, role: 'model' },
        ...(end ? { finishReason: toFinishReason(end.reason) } : {}),
        index: 0,
      },
    ],
    ...(end ? { usageMetadata: toUsage(end.usage) } : {}),
    modelVersion: identity.model,
    responseId: identity.id,
  };
}

const callPart = (call: CollectedToolCall): Record<string, unknown> => ({
  functionCall: { id: call.id, name: call.name, args: toArgumentsObject(call.arguments) },
});

export function toGeminiResponse(
  identity: GeminiIdentity,
  response: CollectedResponse,
): Record<string, unknown> {
  return envelope(
    identity,
    [
      ...(response.text ? [{ text: response.text }] : []),
      ...response.toolCalls.map((call) => callPart(call)),
    ],
    { reason: response.finishReason, usage: response.usage ?? emptyUsage() },
  );
}

/** Each frame is a partial response. Function calls are sent whole, with the last frame. */
export class GeminiStreamSerializer {
  private readonly identity: GeminiIdentity;
  private readonly calls = new Map<number, CollectedToolCall>();
  private usage: NormalizedUsage | null = null;

  constructor(identity: GeminiIdentity) {
    this.identity = identity;
  }

  serialize(event: CanonicalStreamEvent): string {
    switch (event.type) {
      case 'start':
      case 'reasoning_delta':
        return '';
      case 'text_delta':
        return event.text === '' ? '' : frame(envelope(this.identity, [{ text: event.text }]));
      case 'tool_call_delta': {
        const call = this.calls.get(event.index) ?? { id: '', name: '', arguments: '' };
        if (event.id) call.id = event.id;
        if (event.name) call.name = event.name;
        call.arguments += event.argumentsDelta ?? '';
        this.calls.set(event.index, call);
        return '';
      }
      case 'usage':
        this.usage = event.usage;
        return '';
      case 'finish':
        return frame(
          envelope(this.identity, [...this.calls.values()].map(callPart), {
            reason: event.reason,
            usage: this.usage ?? emptyUsage(),
          }),
        );
      case 'error':
        return frame(toGeminiError(event.error));
    }
  }
}

const frame = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;

/** Google's resource has no fields for tools, vision or structured output: they are in the text. */
export function toGeminiModel(model: ModelDescriptor): Record<string, unknown> {
  const { streaming, tools, structuredOutput, vision } = model.capabilities;
  const abilities = [
    ...(streaming ? ['streaming'] : []),
    ...(tools ? ['function calling'] : []),
    ...(structuredOutput ? ['structured output'] : []),
    ...(vision ? ['image input'] : []),
  ];
  return {
    name: `models/${model.id}`,
    displayName: model.displayName,
    description: `Supports: ${abilities.join(', ') || 'text only'}.`,
    ...(model.contextWindow === null ? {} : { inputTokenLimit: model.contextWindow }),
    ...(model.maxOutputTokens === null ? {} : { outputTokenLimit: model.maxOutputTokens }),
    supportedGenerationMethods: [
      'generateContent',
      ...(streaming ? ['streamGenerateContent'] : []),
    ],
  };
}

// ---------- Errors ----------

const STATUS: Record<GatewayErrorCode, string> = {
  invalid_api_key: 'UNAUTHENTICATED',
  permission_denied: 'PERMISSION_DENIED',
  model_not_found: 'NOT_FOUND',
  capability_unsupported: 'INVALID_ARGUMENT',
  invalid_request: 'INVALID_ARGUMENT',
  insufficient_credit: 'RESOURCE_EXHAUSTED',
  allowance_exhausted: 'RESOURCE_EXHAUSTED',
  limit_exceeded: 'RESOURCE_EXHAUSTED',
  no_eligible_route: 'UNAVAILABLE',
  provider_not_configured: 'UNAVAILABLE',
  service_unavailable: 'UNAVAILABLE',
  upstream_error: 'INTERNAL',
  upstream_timeout: 'DEADLINE_EXCEEDED',
  internal_error: 'INTERNAL',
};

export function toGeminiError(
  error: GatewayError,
  status: number = error.httpStatus,
): Record<string, unknown> {
  return {
    error: {
      code: status,
      message: error.message,
      status: status === 404 ? 'NOT_FOUND' : status === 409 ? 'ABORTED' : STATUS[error.code],
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: (error instanceof IdempotencyError ? error.refusal : error.code).toUpperCase(),
          domain: 'muxai',
        },
      ],
    },
  };
}
