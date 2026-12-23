// Keeps a conversation inside the model's context window: the oldest turns are left out first;
// system instructions and the latest user turn are always sent.
import { AppError, type CanonicalMessage, type ModelDescriptor } from '@muxai/contracts';
import { approximateInputTokens } from '@muxai/gateway';

const CHAT_MAX_OUTPUT_TOKENS = 4_096;
/** Used when a model does not state its window. */
const DEFAULT_CONTEXT_WINDOW = 32_000;
/** The estimate has no tokenizer behind it, so part of the window stays unused. */
const USABLE_PERCENT = 85;
/** Less room than this for an answer is not worth paying for. */
const MIN_OUTPUT_TOKENS = 256;

export interface FittedContext {
  messages: CanonicalMessage[];
  maxOutputTokens: number;
  /** History messages that were not sent. */
  omitted: number;
}

const tokensOf = (messages: CanonicalMessage[]): number =>
  approximateInputTokens({ model: '', messages, stream: true });

/** `turns` ends with the user message being answered. */
export function fitToContext(
  model: Pick<ModelDescriptor, 'id' | 'contextWindow' | 'maxOutputTokens'>,
  system: CanonicalMessage[],
  turns: CanonicalMessage[],
): FittedContext {
  const window = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const usable = Math.floor((window * USABLE_PERCENT) / 100);
  const output = Math.min(
    model.maxOutputTokens ?? CHAT_MAX_OUTPUT_TOKENS,
    CHAT_MAX_OUTPUT_TOKENS,
    Math.floor(window / 2),
  );
  const overhead = tokensOf([]);
  const sizes = turns.map((turn) => tokensOf([turn]) - overhead);
  let total = tokensOf(system) + sizes.reduce((sum, size) => sum + size, 0);

  let first = 0;
  // Drop until it fits, then make sure the kept history does not open with an orphaned answer.
  while (
    first < turns.length - 1 &&
    (total > usable - output || (first > 0 && turns[first]!.role === 'assistant'))
  ) {
    total -= sizes[first]!;
    first += 1;
  }

  const room = usable - total;
  if (room < Math.min(MIN_OUTPUT_TOKENS, output)) {
    throw new AppError(413, 'CONTEXT_TOO_LARGE', 'This message is too long for the selected model', {
      model: model.id,
      contextWindow: window,
    });
  }
  return {
    messages: [...system, ...turns.slice(first)],
    maxOutputTokens: Math.min(output, room),
    omitted: first,
  };
}
