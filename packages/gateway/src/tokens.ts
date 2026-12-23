// Token estimation without a tokenizer. Two estimators with different purposes:
// - `estimateInputTokens` (conservative, high) sizes the pre-request reservation.
// - `TokenCounter` / `approximateInputTokens` (close to typical) stand in for usage the
//   provider never reported, and for the demo provider's simulated usage.
import type { CanonicalChatRequest, CanonicalContentPart, NormalizedUsage } from '@muxai/contracts';

/** Heuristic allowance per image; actual provider accounting depends on size and detail. */
export const IMAGE_TOKENS_CONSERVATIVE = 2_500;
export const IMAGE_TOKENS_APPROXIMATE = 800;

/** Twelfths of a token, so that all weights are integers. */
const UNIT = 12;

function charUnits(code: number, conservative: boolean): number {
  if (code < 0x80) {
    const letterOrSpace =
      (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || code === 0x20;
    if (!conservative) return 3;
    return letterOrSpace ? 4 : 12;
  }
  if (code < 0x800) return conservative ? 12 : 6; // Latin-1, Arabic, Persian, Cyrillic, ...
  if (code < 0x10000) return conservative ? 24 : 12; // CJK, symbols
  return conservative ? 36 : 24; // emoji and other supplementary planes
}

function units(text: string, conservative: boolean): number {
  let total = 0;
  for (const char of text) total += charUnits(char.codePointAt(0) ?? 0, conservative);
  return total;
}

/** Incremental counter: chunk boundaries do not change the result. */
export class TokenCounter {
  private total = 0;
  add(text: string): void {
    this.total += units(text, false);
  }
  get tokens(): number {
    return Math.ceil(this.total / UNIT);
  }
}

export function approximateTokens(text: string): number {
  return Math.ceil(units(text, false) / UNIT);
}

function inputTokens(req: CanonicalChatRequest, conservative: boolean): number {
  const image = conservative ? IMAGE_TOKENS_CONSERVATIVE : IMAGE_TOKENS_APPROXIMATE;
  const perMessage = conservative ? 8 : 4;
  let tokens = conservative ? 16 : 3;
  let textUnits = 0;
  const add = (text: string | undefined): void => {
    if (text) textUnits += units(text, conservative);
  };
  const addPart = (part: CanonicalContentPart): void => {
    switch (part.type) {
      case 'text':
        add(part.text);
        return;
      case 'image':
        tokens += image;
        return;
      case 'file':
        add(part.name);
        add(part.text);
        return;
      case 'tool_call':
        add(part.id);
        add(part.name);
        add(part.arguments);
        return;
      case 'tool_result':
        add(part.toolCallId);
        add(part.content);
        return;
    }
  };
  for (const message of req.messages) {
    tokens += perMessage;
    add(message.name);
    if (typeof message.content === 'string') add(message.content);
    else message.content.forEach(addPart);
  }
  for (const tool of req.tools ?? []) {
    tokens += perMessage;
    add(tool.name);
    add(tool.description);
    add(JSON.stringify(tool.parameters));
  }
  if (req.responseFormat?.type === 'json_schema') add(JSON.stringify(req.responseFormat.schema));
  return tokens + Math.ceil(textUnits / UNIT);
}

/** Deliberately high estimate of the prompt, for the reservation. */
export function estimateInputTokens(req: CanonicalChatRequest): number {
  return inputTokens(req, true);
}

/** Typical-size estimate of the prompt, used when a provider's usage never arrived. */
export function approximateInputTokens(req: CanonicalChatRequest): number {
  return inputTokens(req, false);
}

export function estimatedUsage(req: CanonicalChatRequest, outputTokens: number): NormalizedUsage {
  return {
    inputTokens: approximateInputTokens(req),
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens,
    reasoningTokens: 0,
    images: 0,
    audioSeconds: 0,
    videoSeconds: 0,
    requests: 1,
    source: 'estimated',
  };
}

/** Prompt size of an embedding request. */
export function embeddingInputTokens(input: readonly string[], conservative: boolean): number {
  return input.reduce(
    (sum, text) =>
      sum + (conservative ? 4 : 0) + Math.max(1, Math.ceil(units(text, conservative) / UNIT)),
    0,
  );
}
