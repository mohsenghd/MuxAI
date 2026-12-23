// Deterministic local demonstration provider. No network, no model, no randomness: the same
// request always produces the same events. Never registered in LIVE mode.
//
// Scripting. Route or provider options (operator) win over directives in the last user message:
//
//   option `behavior` / directive        effect
//   'error'            [[demo:error]]            provider error before any content
//   'connection_error' [[demo:connection_error]] fails without reaching the provider
//   'rate_limit'       [[demo:rate_limit]]       429-style refusal before any content
//   'timeout'          [[demo:timeout]]          never answers until aborted
//   'partial_error'    [[demo:partial_error]]    a few chunks, then a provider error
//   'stall'            [[demo:stall]]            a few chunks, then silence
//   'no_usage'         [[demo:no_usage]]         complete answer, usage never reported
//   'normal'           -                         ignores behaviour directives
//
//   option `latencyMs`     [[demo:latency=250]]      delay before the first chunk (max 60000)
//   option `chunkDelayMs`  [[demo:chunk_delay=20]]   delay between chunks (max 5000)
//   -                      [[demo:tokens=400]]       pad the answer to about this many tokens (max 8000)
//   -                      [[demo:cached=100]]       report this many prompt tokens as cache reads
//   -                      [[demo:reasoning]]        emit a reasoning part first (part of output usage)
//   -                      [[demo:text]]             answer with text although tools are offered
//
// Tools: with `tools` and a tool choice other than 'none', a user turn is answered by calling the
// chosen (or first) tool with arguments generated from its schema; after a tool result the
// answer is text. Images are counted and named by type and size, never looked at; each one adds
// IMAGE_TOKENS_APPROXIMATE to the reported input tokens. Failures scripted by a prompt do not count against the route's health (one user
// must not be able to pause it for everyone); failures scripted by an option do. JSON output is generated from the requested schema.
import type {
  CanonicalChatRequest,
  CanonicalMediaRequest,
  CanonicalMediaResult,
  CanonicalStreamEvent,
  ProviderAdapter,
  UpstreamContext,
} from '@muxai/contracts';
import { emptyUsage } from '@muxai/contracts';
import { UpstreamError } from '../errors.ts';
import { approximateInputTokens, approximateTokens, TokenCounter } from '../tokens.ts';
import { demoEmbedding } from './demo-embedding.ts';
import { demoMedia } from './demo-media.ts';
import { sampleFromSchema } from './demo-schema.ts';

export const DEMO_BEHAVIORS = [
  'normal',
  'error',
  'connection_error',
  'rate_limit',
  'timeout',
  'partial_error',
  'stall',
  'no_usage',
] as const;
export type DemoBehavior = (typeof DEMO_BEHAVIORS)[number];

const DIRECTIVE = /\[\[demo:([a-z_]+)(?:=(\d{1,6}))?\]\]/g;
const CHUNK_CHARS = 24;
const PARTIAL_CHUNKS = 3;

interface Script {
  behavior: DemoBehavior;
  /** Whether the behaviour comes from an option rather than from the prompt. */
  byOperator: boolean;
  latencyMs: number;
  chunkDelayMs: number;
  tokens: number;
  cached: number;
  reasoning: boolean;
  forceText: boolean;
  /** Last user message without directives. */
  prompt: string;
}

export function createDemoAdapter(): ProviderAdapter {
  return {
    kind: 'demo',
    chat,
    embed: async (req) => demoEmbedding(req),
    media,
    healthCheck: async () => ({ ok: true, latencyMs: 0, detail: 'local demo provider' }),
  };
}

async function* chat(
  req: CanonicalChatRequest,
  ctx: UpstreamContext,
): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
  const script = readScript(req, ctx.options);
  try {
    if (script.behavior === 'connection_error') {
      throw new UpstreamError('upstream_error', 'The model provider could not be reached.', {
        reachedProvider: false,
        detail: 'scripted connection error',
        affectsHealth: script.byOperator,
      });
    }
    await delay(script.latencyMs, ctx.signal);
    switch (script.behavior) {
      case 'error':
        throw scriptedError(script);
      case 'rate_limit':
        throw new UpstreamError(
          'upstream_error',
          'The model provider is temporarily at capacity.',
          {
            attemptResult: 'rate_limited',
            retryAfterSeconds: 1,
            detail: 'scripted rate limit',
            affectsHealth: script.byOperator,
          },
        );
      case 'timeout':
        await untilAborted(ctx);
        return;
      default:
        break;
    }

    const output = new TokenCounter();
    let reasoningTokens = 0;
    let emitted = 0;
    const answer = compose(req, script);

    if (script.reasoning) {
      const reasoning = 'Demo reasoning: no model was called.';
      output.add(reasoning);
      reasoningTokens = approximateTokens(reasoning);
      yield { type: 'reasoning_delta', text: reasoning };
    }

    const interrupted = script.behavior === 'partial_error' || script.behavior === 'stall';
    for (const event of answer.events) {
      if (interrupted && emitted >= PARTIAL_CHUNKS) break;
      if (emitted > 0) await delay(script.chunkDelayMs, ctx.signal);
      if (event.type === 'text_delta') output.add(event.text);
      if (event.type === 'tool_call_delta')
        output.add(`${event.name ?? ''}${event.argumentsDelta ?? ''}`);
      emitted += 1;
      yield event;
    }
    if (script.behavior === 'partial_error') throw scriptedError(script);
    if (script.behavior === 'stall') {
      await untilAborted(ctx);
      return;
    }

    yield { type: 'finish', reason: answer.finish };
    if (script.behavior !== 'no_usage') {
      const prompt = approximateInputTokens(req);
      const cached = Math.min(script.cached, prompt);
      yield {
        type: 'usage',
        usage: {
          inputTokens: prompt - cached,
          cachedInputTokens: cached,
          cacheWriteTokens: 0,
          outputTokens: output.tokens,
          reasoningTokens: Math.min(reasoningTokens, output.tokens),
          images: 0,
          audioSeconds: 0,
          videoSeconds: 0,
          requests: 1,
          source: 'provider',
        },
      };
    }
  } catch (error) {
    yield {
      type: 'error',
      error:
        error instanceof UpstreamError
          ? error
          : new UpstreamError('upstream_error', 'The request was cancelled.', {
              attemptResult: 'aborted',
              failover: false,
              cause: error,
            }),
    };
  }
}

/** Behaviours apply before the result; a media result is delivered whole, so nothing is partial. */
async function media(
  req: CanonicalMediaRequest,
  ctx: UpstreamContext,
  onProgress?: (percent: number) => void,
): Promise<CanonicalMediaResult> {
  const text = 'prompt' in req ? req.prompt : 'text' in req ? req.text : '';
  const script = readScriptText(text, ctx.options);
  if (script.behavior === 'connection_error') {
    throw new UpstreamError('upstream_error', 'The model provider could not be reached.', {
      reachedProvider: false,
      detail: 'scripted connection error',
      affectsHealth: script.byOperator,
    });
  }
  const steps = 4;
  for (let step = 0; step < steps; step += 1) {
    onProgress?.((step * 100) / steps);
    await delay(script.latencyMs / steps, ctx.signal).catch((cause: unknown) => {
      // Nothing was made and nobody bills for it. (`stall` and `timeout` play a silent provider.)
      throw new UpstreamError('upstream_error', 'The request was cancelled.', {
        attemptResult: 'aborted',
        failover: false,
        knownUsage: emptyUsage('provider'),
        cause,
      });
    });
  }
  if (script.behavior === 'timeout' || script.behavior === 'stall') await untilAborted(ctx);
  if (script.behavior !== 'normal' && script.behavior !== 'no_usage') throw scriptedError(script);
  const result = demoMedia(req, script.prompt);
  onProgress?.(100);
  return script.behavior === 'no_usage' ? { ...result, usage: emptyUsage('unknown') } : result;
}

const scriptedError = (script: Script): UpstreamError =>
  new UpstreamError('upstream_error', 'The model provider returned an error.', {
    detail: 'scripted provider error',
    affectsHealth: script.byOperator,
  });

// ---------- Script ----------

function readScript(req: CanonicalChatRequest, options: Record<string, unknown>): Script {
  return readScriptText(lastUserText(req), options);
}

function readScriptText(text: string, options: Record<string, unknown>): Script {
  const directives = new Map<string, number>();
  for (const match of text.matchAll(DIRECTIVE))
    directives.set(match[1] as string, Number(match[2] ?? 0));

  const isBehavior = (value: unknown): value is DemoBehavior =>
    (DEMO_BEHAVIORS as readonly unknown[]).includes(value);
  const optionBehavior = isBehavior(options.behavior) ? options.behavior : null;
  const promptBehavior = [...directives.keys()].find(isBehavior) ?? 'normal';
  const amount = (option: unknown, directive: string, max: number): number => {
    const value =
      typeof option === 'number' && option >= 0 ? option : (directives.get(directive) ?? 0);
    return Math.min(value, max);
  };
  return {
    behavior: optionBehavior ?? promptBehavior,
    byOperator: optionBehavior !== null,
    latencyMs: amount(options.latencyMs, 'latency', 60_000),
    chunkDelayMs: amount(options.chunkDelayMs, 'chunk_delay', 5_000),
    tokens: amount(undefined, 'tokens', 8_000),
    cached: amount(undefined, 'cached', 1_000_000),
    reasoning: directives.has('reasoning'),
    forceText: directives.has('text'),
    prompt: text.replace(DIRECTIVE, '').trim(),
  };
}

function lastUserText(req: CanonicalChatRequest): string {
  const message = req.messages.findLast((m) => m.role === 'user');
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  return message.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Silence until the caller gives up or the route's total timeout passes. */
async function untilAborted(ctx: UpstreamContext): Promise<void> {
  await delay(ctx.timeoutMs, ctx.signal);
  throw new UpstreamError('upstream_timeout', 'The model provider did not respond in time.', {
    attemptResult: 'timeout',
    detail: 'scripted silence',
  });
}

// ---------- Answer ----------

interface Answer {
  events: CanonicalStreamEvent[];
  finish: 'stop' | 'length' | 'tool_calls';
}

function compose(req: CanonicalChatRequest, script: Script): Answer {
  const tool = script.forceText ? null : chosenTool(req);
  if (tool) {
    const args = JSON.stringify(sampleFromSchema(tool.parameters, script.prompt));
    return {
      events: [
        // Derived from the turn, so repeated calls in one conversation have distinct IDs.
        {
          type: 'tool_call_delta',
          index: 0,
          id: `call_demo_${req.messages.length}`,
          name: tool.name,
          argumentsDelta: '',
        },
        ...pieces(args).map((argumentsDelta): CanonicalStreamEvent => ({
          type: 'tool_call_delta',
          index: 0,
          argumentsDelta,
        })),
      ],
      finish: 'tool_calls',
    };
  }

  let text: string;
  const format = req.responseFormat;
  if (format?.type === 'json_schema')
    text = JSON.stringify(sampleFromSchema(format.schema, 'demo response'));
  else if (format?.type === 'json_object') {
    text = JSON.stringify({
      demo: true,
      message: 'Demo response from the local demo provider. No AI model was called.',
    });
  } else text = prose(req, script);

  let finish: Answer['finish'] = 'stop';
  for (const stop of req.stop ?? []) {
    const at = text.indexOf(stop);
    if (at >= 0) text = text.slice(0, at);
  }
  if (req.maxOutputTokens !== undefined && approximateTokens(text) > req.maxOutputTokens) {
    text = truncate(text, req.maxOutputTokens);
    finish = 'length';
  }
  return {
    events: pieces(text).map((piece): CanonicalStreamEvent => ({
      type: 'text_delta',
      text: piece,
    })),
    finish,
  };
}

function chosenTool(
  req: CanonicalChatRequest,
): NonNullable<CanonicalChatRequest['tools']>[number] | null {
  if (!req.tools || req.toolChoice === 'none') return null;
  if (typeof req.toolChoice === 'object') {
    const { name } = req.toolChoice;
    return req.tools.find((t) => t.name === name) ?? null;
  }
  if (req.toolChoice !== 'required' && req.messages.at(-1)?.role !== 'user') return null;
  return req.tools[0] ?? null;
}

function prose(req: CanonicalChatRequest, script: Script): string {
  const persian = /[\u0600-\u06FF]/.test(script.prompt);
  const quoted = [...script.prompt.replace(/\s+/g, ' ')].slice(0, 200).join('');
  const lines = persian
    ? [
        'این یک پاسخ نمایشی از ارائه‌دهندهٔ نمایشی محلی MuxAI است و هیچ مدل هوش مصنوعی فراخوانی نشده است.',
      ]
    : ['This is a demo response from the local MuxAI demo provider. No AI model was called.'];
  const last = req.messages.at(-1);
  if (last?.role === 'tool' && typeof last.content !== 'string') {
    const result = last.content.find((p) => p.type === 'tool_result');
    if (result)
      lines.push(`${persian ? 'نتیجهٔ ابزار' : 'Tool result'}: ${result.content.slice(0, 200)}`);
  } else if (quoted) {
    lines.push(persian ? `پیام شما: «${quoted}»` : `You wrote: "${quoted}"`);
  }
  const images = describeImages(req, persian);
  if (images) lines.push(images);
  let text = lines.join('\n\n');
  const filler = persian
    ? ' متن نمایشی برای آزمون جریان پاسخ.'
    : ' Demo filler text for testing streamed output.';
  const missing = script.tokens - approximateTokens(text);
  if (missing > 0) text += filler.repeat(Math.ceil(missing / approximateTokens(filler)) + 1);
  return script.tokens > 0 ? truncate(text, script.tokens) : text;
}

const MAX_LISTED_IMAGES = 8;

/** What arrived, for all messages of the request. `null` without images. */
function describeImages(req: CanonicalChatRequest, persian: boolean): string | null {
  const images = req.messages.flatMap((message) =>
    typeof message.content === 'string'
      ? []
      : message.content.filter((part) => part.type === 'image'),
  );
  if (images.length === 0) return null;
  const listed = images.slice(0, MAX_LISTED_IMAGES).map((image) => {
    if (image.base64 === undefined)
      return persian ? 'با نشانی، دریافت نشد' : 'by URL, not downloaded';
    const bytes = Buffer.byteLength(image.base64, 'base64');
    const type = image.mediaType ?? 'image';
    // Isolated, or the Latin type and the number swap places inside the right-to-left sentence.
    return persian
      ? `نوع \u2066${type}\u2069، حجم \u2066${bytes}\u2069 بایت`
      : `${type}, ${bytes} bytes`;
  });
  const separator = persian ? '؛ ' : '; ';
  if (images.length > listed.length) listed.push('...');
  const list = listed.join(separator);
  return persian
    ? `تعداد تصویرهای این درخواست: ${images.length} (${list}). ارائه‌دهندهٔ نمایشی به محتوای تصویرها نگاه نمی‌کند.`
    : `Images in this request: ${images.length} (${list}). The demo provider does not look at them.`;
}

function truncate(text: string, maxTokens: number): string {
  const counter = new TokenCounter();
  let out = '';
  for (const char of text) {
    counter.add(char);
    if (counter.tokens > maxTokens) break;
    out += char;
  }
  return out;
}

function pieces(text: string): string[] {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += CHUNK_CHARS)
    out.push(chars.slice(i, i + CHUNK_CHARS).join(''));
  return out;
}
