// One Studio model call, turned into the Studio stream protocol. Studio never talks to a
// provider: everything goes through GatewayClient, and always with `funding: 'subscription'`,
// so a member's usage can never fall through to the workspace wallet.
import { nanoid } from 'nanoid';
import { AppError, BillingError, formatNanoUsd, GatewayError } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  GatewayCallOptions,
  GatewayClient,
  NanoUsd,
  NormalizedUsage,
  Principal,
  StudioMessageStatus,
  StudioStreamEvent,
  StudioUsageDto,
  AssistantStepDto,
} from '@muxai/contracts';
import type { AssistantEvent } from './assistant-run.ts';
import type { CitationRef } from './knowledge.service.ts';

export interface RunResult {
  text: string;
  reasoning: string;
  status: Exclude<StudioMessageStatus, 'STREAMING'>;
  usage: NormalizedUsage | null;
  charged: NanoUsd | null;
  finishReason: string | null;
  errorCode: string | null;
  steps: AssistantStepDto[];
  citations: CitationRef[];
}

export interface RunSink {
  /** Failed before producing anything: undo, the caller receives an ordinary HTTP error. */
  rejected(): Promise<void>;
  /** Called exactly once for every run that was not rejected, even when the client is gone. */
  finished(result: RunResult): Promise<void>;
}

export const DISCARD: RunSink = { rejected: async () => {}, finished: async () => {} };

export interface RunOptions {
  surface: NonNullable<GatewayCallOptions['surface']>;
  signal: AbortSignal;
  ids: { conversationId: string | null; userMessageId: string | null; messageId: string | null };
  demo: boolean;
  omittedMessages?: number;
  /** Replaces the single gateway call (assistants make several). */
  source?: () => AsyncIterable<AssistantEvent>;
}

export function newRequestId(): string {
  return `studio_${nanoid(24)}`;
}

export function toUsageDto(usage: NormalizedUsage): StudioUsageDto {
  return {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    source: usage.source,
  };
}

function errorEvent(error: unknown): Extract<StudioStreamEvent, { type: 'error' }> {
  if (error instanceof AppError) {
    return { type: 'error', code: error.code, message: error.message, details: { ...error.details } };
  }
  if (error instanceof GatewayError || error instanceof BillingError) {
    return { type: 'error', code: error.code.toUpperCase(), message: error.message, details: { ...error.details } };
  }
  return { type: 'error', code: 'INTERNAL_ERROR', message: 'Internal server error', details: {} };
}

/**
 * The first `next()` of the returned generator throws when the gateway refuses the request
 * (allowance, plan, limits, provider failure before output), so the caller can still answer with
 * a real HTTP status.
 */
export async function* runStream(
  gateway: GatewayClient,
  principal: Principal,
  request: CanonicalChatRequest,
  options: RunOptions,
  sink: RunSink,
  onInternalError: (error: unknown) => void,
): AsyncGenerator<StudioStreamEvent, void, undefined> {
  const { signal } = options;
  const call: AsyncIterable<AssistantEvent> = options.source
    ? options.source()
    : gateway.chat(request, principal, {
        funding: 'subscription',
        requestId: newRequestId(),
        surface: options.surface,
        signal,
      });
  const events = call[Symbol.asyncIterator]();

  let step: IteratorResult<AssistantEvent> | null = null;
  try {
    step = await events.next();
  } catch (error) {
    if (!signal.aborted) {
      await sink.rejected();
      throw error;
    }
  }

  const result: RunResult = {
    text: '',
    reasoning: '',
    status: 'PARTIAL',
    usage: null,
    charged: null,
    finishReason: null,
    errorCode: null,
    steps: [],
    citations: [],
  };
  let failure: Extract<StudioStreamEvent, { type: 'error' }> | null = null;
  let saved = false;
  const save = async (): Promise<void> => {
    if (saved) return;
    saved = true;
    if (result.finishReason !== null && !failure) result.status = 'COMPLETE';
    else if (failure && !signal.aborted) {
      result.status = result.text ? 'PARTIAL' : 'ERROR';
      result.errorCode = failure.code;
    } else result.status = 'PARTIAL';
    await sink.finished(result);
  };

  try {
    yield {
      type: 'started',
      ...options.ids,
      model: request.model,
      demo: options.demo,
      omittedMessages: options.omittedMessages ?? 0,
    };
    let next = step;
    for (; next && !next.done; next = await events.next()) {
      const event = next.value;
      switch (event.type) {
        case 'start':
          break; // the route id is internal and never leaves the server
        case 'text_delta':
          result.text += event.text;
          yield { type: 'delta', text: event.text };
          break;
        case 'reasoning_delta':
          result.reasoning += event.text;
          yield { type: 'reasoning', text: event.text };
          break;
        case 'tool_call_delta': {
          const { type: _type, ...call } = event;
          yield { type: 'tool_call', ...call };
          break;
        }
        case 'usage':
          result.usage = event.usage;
          result.charged = event.charged ?? null;
          yield {
            type: 'usage',
            usage: toUsageDto(event.usage),
            charged: event.charged === undefined ? null : formatNanoUsd(event.charged),
          };
          break;
        case 'step':
          result.steps.push(event.step);
          yield { type: 'step', step: event.step };
          break;
        case 'sources':
          result.citations = event.refs;
          yield { type: 'citations', citations: event.citations };
          break;
        case 'finish':
          result.finishReason = event.reason;
          break;
        case 'error':
          failure = errorEvent(event.error);
          break;
      }
    }
  } catch (error) {
    failure = errorEvent(error);
    if (failure.code === 'INTERNAL_ERROR' && !signal.aborted) onInternalError(error);
  } finally {
    // Settles the reservation if this generator is abandoned, then records what was produced.
    await events.return?.().catch(onInternalError);
    await save();
  }
  if (failure && !signal.aborted) yield failure;
  else yield { type: 'finish', reason: result.finishReason ?? 'stopped', status: result.status };
}
