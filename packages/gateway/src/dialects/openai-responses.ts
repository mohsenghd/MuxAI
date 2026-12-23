// Inbound OpenAI Responses dialect. Shapes checked 2026-12-23 against
//   https://developers.openai.com/api/reference/resources/responses/methods/create
//   https://developers.openai.com/api/docs/guides/migrate-to-responses
//   https://developers.openai.com/api/docs/guides/function-calling
//   https://developers.openai.com/api/docs/guides/streaming-responses
//
// Stateless: nothing is stored, so every response says `store: false`. Refused with 400: anything that
// needs stored state (`previous_response_id`, `conversation`, `background`, stored prompts), built-in
// tools, files. Reasoning items in the input are dropped; reasoning is counted but not returned.
import { z } from 'zod';
import { emptyUsage, GatewayError } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalStreamEvent,
  FinishReason,
  NormalizedUsage,
} from '@muxai/contracts';
import type { CollectedResponse, CollectedToolCall } from '../collector.ts';
import { invalid, isHttpUrl, parseBody, parseImageDataUrl, unknownParameters } from './common.ts';
import { toOpenAiError } from './openai-errors.ts';

const functionName = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'must be 1-64 letters, digits, underscores or dashes');
const contentPart = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  refusal: z.string().optional(),
  image_url: z.string().nullish(),
});
const content = z.union([z.string(), z.array(contentPart)]);
const item = z.looseObject({
  type: z.string().optional(),
  role: z.enum(['user', 'assistant', 'system', 'developer']).optional(),
  content: content.nullish(),
  call_id: z.string().optional(),
  name: z.string().optional(),
  arguments: z.string().optional(),
  output: content.optional(),
});

const schema = z.looseObject({
  model: z.string().min(1).max(256),
  input: z.union([z.string().min(1), z.array(item).min(1)]),
  instructions: z.string().nullish(),
  max_output_tokens: z.number().int().positive().nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  top_p: z.number().min(0).max(1).nullish(),
  tools: z
    .array(
      z.looseObject({
        type: z.string(),
        name: z.string().optional(),
        description: z.string().nullish(),
        parameters: z.record(z.string(), z.unknown()).nullish(),
        strict: z.boolean().nullish(),
      }),
    )
    .max(128)
    .nullish(),
  tool_choice: z
    .union([
      z.enum(['none', 'auto', 'required']),
      z.looseObject({ type: z.string(), name: z.string().optional() }),
    ])
    .nullish(),
  parallel_tool_calls: z.boolean().nullish(),
  text: z
    .looseObject({
      format: z
        .discriminatedUnion('type', [
          z.looseObject({ type: z.literal('text') }),
          z.looseObject({ type: z.literal('json_object') }),
          z.looseObject({
            type: z.literal('json_schema'),
            name: functionName,
            schema: z.record(z.string(), z.unknown()),
            strict: z.boolean().nullish(),
          }),
        ])
        .nullish(),
    })
    .nullish(),
  reasoning: z.looseObject({ effort: z.string().min(1).max(32).nullish() }).nullish(),
  stream: z.boolean().nullish(),
  store: z.boolean().nullish(),
  background: z.boolean().nullish(),
});
const UNDERSTOOD = new Set(Object.keys(schema.shape));
/** They stand for a conversation or prompt kept on the server. */
const REFUSED_STATE = ['previous_response_id', 'conversation', 'prompt'];
const REFUSED = ['top_logprobs', 'max_tool_calls'];
const UNDERSTOOD_TEXT = new Set(['format']);
const UNDERSTOOD_REASONING = new Set(['effort']);

/** Request settings the response repeats. */
export type ResponseEcho = Record<string, unknown>;

export interface ParsedOpenAiResponses {
  request: CanonicalChatRequest;
  echo: ResponseEcho;
  ignoredParameters: string[];
}

export function parseOpenAiResponsesRequest(body: unknown): ParsedOpenAiResponses {
  const input = parseBody(schema, body);
  for (const name of REFUSED_STATE) {
    if (input[name] !== undefined && input[name] !== null)
      throw invalid(`'${name}' is not supported; send the whole conversation in 'input'.`, name);
  }
  for (const name of REFUSED) {
    if (input[name] !== undefined && input[name] !== null)
      throw invalid(`'${name}' is not supported.`, name);
  }
  if (input.background) throw invalid("'background' is not supported.", 'background');

  const messages: CanonicalMessage[] = [];
  if (input.instructions) messages.push({ role: 'system', content: input.instructions });
  if (typeof input.input === 'string') messages.push({ role: 'user', content: input.input });
  else input.input.forEach((entry, i) => addItem(messages, entry, `input[${i}]`));
  if (!messages.some((message) => message.role !== 'system')) {
    throw invalid("'input' contains no message.", 'input');
  }

  const request: CanonicalChatRequest = {
    model: input.model,
    messages,
    stream: input.stream ?? false,
  };
  if (input.tools && input.tools.length > 0) {
    request.tools = input.tools.map((tool, i) => {
      if (tool.type !== 'function') {
        throw unsupported(
          `Tool type '${tool.type}' is not supported.`,
          `tools[${i}].type`,
          'tools',
        );
      }
      const name = functionName.safeParse(tool.name);
      if (!name.success) throw invalid('Invalid function name.', `tools[${i}].name`);
      return {
        name: name.data,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.parameters ?? { type: 'object', properties: {} },
        ...(typeof tool.strict === 'boolean' ? { strict: tool.strict } : {}),
      };
    });
  }
  const choice = input.tool_choice;
  if (typeof choice === 'object' && choice !== null) {
    const { name } = choice;
    if (choice.type !== 'function' || !request.tools?.some((tool) => tool.name === name)) {
      throw invalid("'tool_choice' must name a function in 'tools'.", 'tool_choice');
    }
    request.toolChoice = { name: name as string };
  } else if (choice === 'required' && !request.tools) {
    throw invalid("'tool_choice' requires 'tools'.", 'tool_choice');
  } else if (choice && request.tools) request.toolChoice = choice;

  const format = input.text?.format;
  if (format?.type === 'json_schema') {
    request.responseFormat = {
      type: 'json_schema',
      name: format.name,
      schema: format.schema,
      ...(typeof format.strict === 'boolean' ? { strict: format.strict } : {}),
    };
  } else if (format) request.responseFormat = { type: format.type };
  if (typeof input.max_output_tokens === 'number')
    request.maxOutputTokens = input.max_output_tokens;
  if (typeof input.temperature === 'number') request.temperature = input.temperature;
  if (typeof input.top_p === 'number') request.topP = input.top_p;
  if (typeof input.parallel_tool_calls === 'boolean')
    request.parallelToolCalls = input.parallel_tool_calls;
  if (input.reasoning?.effort) request.reasoningEffort = input.reasoning.effort;

  return {
    request,
    echo: {
      instructions: input.instructions ?? null,
      max_output_tokens: input.max_output_tokens ?? null,
      parallel_tool_calls: input.parallel_tool_calls ?? true,
      previous_response_id: null,
      reasoning: { effort: input.reasoning?.effort ?? null, summary: null },
      store: false,
      temperature: input.temperature ?? null,
      text: { format: format ?? { type: 'text' } },
      tool_choice: choice ?? 'auto',
      tools: input.tools ?? [],
      top_p: input.top_p ?? null,
      truncation: 'disabled',
      metadata: {},
    },
    ignoredParameters: [
      ...unknownParameters(input, UNDERSTOOD),
      ...unknownParameters(input.text ?? {}, UNDERSTOOD_TEXT, 'text.'),
      ...unknownParameters(input.reasoning ?? {}, UNDERSTOOD_REASONING, 'reasoning.'),
      ...(input.store === true ? ['store'] : []),
    ],
  };
}

function unsupported(message: string, param: string, capability: string): GatewayError {
  return new GatewayError('capability_unsupported', message, { param, capability });
}

function addItem(messages: CanonicalMessage[], entry: z.infer<typeof item>, at: string): void {
  switch (entry.type ?? 'message') {
    case 'message': {
      if (!entry.role) throw invalid("Messages need a 'role'.", `${at}.role`);
      if (entry.content === undefined || entry.content === null)
        throw invalid("Messages need 'content'.", `${at}.content`);
      if (entry.role === 'user') {
        messages.push({ role: 'user', content: toUserContent(entry.content, `${at}.content`) });
      } else if (entry.role === 'assistant') {
        addAssistantParts(messages, [
          { type: 'text', text: toText(entry.content, `${at}.content`) },
        ]);
      } else {
        messages.push({ role: 'system', content: toText(entry.content, `${at}.content`) });
      }
      return;
    }
    case 'function_call':
      if (!entry.call_id || !entry.name || entry.arguments === undefined) {
        throw invalid("A function call needs 'call_id', 'name' and 'arguments'.", at);
      }
      addAssistantParts(messages, [
        { type: 'tool_call', id: entry.call_id, name: entry.name, arguments: entry.arguments },
      ]);
      return;
    case 'function_call_output':
      if (!entry.call_id || entry.output === undefined) {
        throw invalid("A function call output needs 'call_id' and 'output'.", at);
      }
      messages.push({
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: entry.call_id,
            content: toText(entry.output, `${at}.output`),
          },
        ],
      });
      return;
    case 'reasoning':
      return; // only the vendor that wrote it can read it
    default:
      throw unsupported(
        `Input items of type '${entry.type}' are not supported.`,
        `${at}.type`,
        'input_item',
      );
  }
}

/** An assistant turn is several items here and one message in the canonical form. */
function addAssistantParts(messages: CanonicalMessage[], parts: CanonicalContentPart[]): void {
  const last = messages.at(-1);
  if (last?.role === 'assistant' && typeof last.content !== 'string') last.content.push(...parts);
  else messages.push({ role: 'assistant', content: parts });
}

function toUserContent(value: z.infer<typeof content>, at: string): CanonicalMessage['content'] {
  if (typeof value === 'string') return value;
  return value.map((part, i): CanonicalContentPart => {
    if (part.type === 'input_text' && part.text !== undefined)
      return { type: 'text', text: part.text };
    if (part.type === 'input_image' && part.image_url) {
      const data = parseImageDataUrl(part.image_url);
      if (data) return { type: 'image', ...data };
      // The gateway never fetches this URL; it is passed to the provider.
      if (isHttpUrl(part.image_url)) return { type: 'image', url: part.image_url };
      throw invalid('Expected an http(s) URL or a base64 image data URL.', `${at}[${i}].image_url`);
    }
    throw unsupported(
      `Content parts of type '${part.type}' are not supported in this form.`,
      `${at}[${i}]`,
      part.type,
    );
  });
}

function toText(value: z.infer<typeof content>, at: string): string {
  if (typeof value === 'string') return value;
  return value
    .map((part, i) => {
      const text = part.type === 'refusal' ? part.refusal : part.text;
      if (text === undefined)
        throw unsupported('Only text is supported here.', `${at}[${i}]`, part.type);
      return text;
    })
    .join('\n');
}

// ---------- Output ----------

export interface ResponseIdentity {
  /** Without a prefix; item IDs are derived from it. */
  id: string;
  created: number;
  model: string;
  echo: ResponseEcho;
}

function toUsage(usage: NormalizedUsage): Record<string, unknown> {
  const input = usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens;
  return {
    input_tokens: input,
    input_tokens_details: {
      cached_tokens: usage.cachedInputTokens,
      cache_write_tokens: usage.cacheWriteTokens,
    },
    output_tokens: usage.outputTokens,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
    total_tokens: input + usage.outputTokens,
  };
}

const INCOMPLETE: Partial<Record<FinishReason, string>> = {
  length: 'max_output_tokens',
  content_filter: 'content_filter',
};

function envelope(
  { id, created, model, echo }: ResponseIdentity,
  state: {
    status: 'in_progress' | 'completed' | 'incomplete' | 'failed';
    output: unknown[];
    usage: NormalizedUsage | null;
    reason?: string | undefined;
    error?: { code: string; message: string };
  },
): Record<string, unknown> {
  return {
    id: `resp_${id}`,
    object: 'response',
    created_at: created,
    status: state.status,
    error: state.error ?? null,
    incomplete_details: state.reason ? { reason: state.reason } : null,
    model,
    output: state.output,
    ...echo,
    usage: state.usage ? toUsage(state.usage) : null,
  };
}

const textPart = (text: string): Record<string, unknown> => ({
  type: 'output_text',
  text,
  annotations: [],
  logprobs: [],
});
const messageItem = (id: string, text: string, status: string): Record<string, unknown> => ({
  id: `msg_${id}`,
  type: 'message',
  status,
  role: 'assistant',
  content: status === 'in_progress' ? [] : [textPart(text)],
});
const callItem = (
  id: string,
  index: number,
  call: CollectedToolCall,
  status: string,
): Record<string, unknown> => ({
  id: `fc_${id}_${index}`,
  type: 'function_call',
  status,
  call_id: call.id,
  name: call.name,
  arguments: status === 'in_progress' ? '' : call.arguments,
});

export function toOpenAiResponse(
  identity: ResponseIdentity,
  response: CollectedResponse,
): Record<string, unknown> {
  const reason = INCOMPLETE[response.finishReason];
  const status = reason ? 'incomplete' : 'completed';
  return envelope(identity, {
    status,
    reason,
    usage: response.usage ?? emptyUsage(),
    output: [
      ...(response.text || response.toolCalls.length === 0
        ? [messageItem(identity.id, response.text, status)]
        : []),
      ...response.toolCalls.map((call, i) => callItem(identity.id, i, call, 'completed')),
    ],
  });
}

type OpenItem =
  | { kind: 'message'; output: number; text: string }
  | { kind: 'call'; output: number; index: number; call: CollectedToolCall };

/** Canonical events to the documented event sequence. */
export class OpenAiResponsesStreamSerializer {
  private readonly identity: ResponseIdentity;
  private sequence = 0;
  private open: OpenItem | null = null;
  private readonly done: unknown[] = [];
  private usage: NormalizedUsage | null = null;

  constructor(identity: ResponseIdentity) {
    this.identity = identity;
  }

  serialize(event: CanonicalStreamEvent): string {
    const { id } = this.identity;
    switch (event.type) {
      case 'start': {
        const response = envelope(this.identity, {
          status: 'in_progress',
          output: [],
          usage: null,
        });
        return (
          this.frame('response.created', { response }) +
          this.frame('response.in_progress', { response })
        );
      }
      case 'reasoning_delta':
        return '';
      case 'text_delta': {
        let out = '';
        if (this.open?.kind !== 'message') {
          out = this.close('completed');
          this.open = { kind: 'message', output: this.done.length, text: '' };
          out +=
            this.frame('response.output_item.added', {
              output_index: this.open.output,
              item: messageItem(id, '', 'in_progress'),
            }) +
            this.frame('response.content_part.added', { ...this.textAt(), part: textPart('') });
        }
        this.open.text += event.text;
        return (
          out +
          this.frame('response.output_text.delta', {
            ...this.textAt(),
            delta: event.text,
            logprobs: [],
          })
        );
      }
      case 'tool_call_delta': {
        let out = '';
        if (this.open?.kind !== 'call' || this.open.index !== event.index) {
          out = this.close('completed');
          const call = {
            id: event.id ?? `call_${id}_${event.index}`,
            name: event.name ?? '',
            arguments: '',
          };
          this.open = { kind: 'call', output: this.done.length, index: event.index, call };
          out += this.frame('response.output_item.added', {
            output_index: this.open.output,
            item: callItem(id, event.index, call, 'in_progress'),
          });
        }
        if (!event.argumentsDelta) return out;
        this.open.call.arguments += event.argumentsDelta;
        return (
          out +
          this.frame('response.function_call_arguments.delta', {
            item_id: `fc_${id}_${event.index}`,
            output_index: this.open.output,
            delta: event.argumentsDelta,
          })
        );
      }
      case 'usage':
        this.usage = event.usage;
        return '';
      case 'finish': {
        const reason = INCOMPLETE[event.reason];
        const status = reason ? 'incomplete' : 'completed';
        const closing = this.close(status);
        return (
          closing +
          this.frame(`response.${status}`, {
            response: envelope(this.identity, {
              status,
              reason,
              output: this.done,
              usage: this.usage ?? emptyUsage(),
            }),
          })
        );
      }
      case 'error': {
        const closing = this.close('incomplete');
        const { error } = toOpenAiError(event.error);
        return (
          closing +
          this.frame('response.failed', {
            response: envelope(this.identity, {
              status: 'failed',
              output: this.done,
              usage: this.usage,
              error: { code: error.code ?? 'server_error', message: error.message },
            }),
          })
        );
      }
    }
  }

  private textAt(): Record<string, unknown> {
    return {
      item_id: `msg_${this.identity.id}`,
      output_index: this.open?.output ?? 0,
      content_index: 0,
    };
  }

  private close(status: string): string {
    const { open } = this;
    if (!open) return '';
    let out: string;
    let item: Record<string, unknown>;
    if (open.kind === 'message') {
      item = messageItem(this.identity.id, open.text, status);
      out =
        this.frame('response.output_text.done', {
          ...this.textAt(),
          text: open.text,
          logprobs: [],
        }) +
        this.frame('response.content_part.done', { ...this.textAt(), part: textPart(open.text) });
    } else {
      item = callItem(this.identity.id, open.index, open.call, status);
      out = this.frame('response.function_call_arguments.done', {
        item_id: item.id,
        output_index: open.output,
        name: open.call.name,
        arguments: open.call.arguments,
      });
    }
    out += this.frame('response.output_item.done', { output_index: open.output, item });
    this.done.push(item);
    this.open = null;
    return out;
  }

  private frame(type: string, data: Record<string, unknown>): string {
    const frame = `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: this.sequence, ...data })}\n\n`;
    this.sequence += 1;
    return frame;
  }
}
