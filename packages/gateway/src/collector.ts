import { GatewayError } from '@muxai/contracts';
import type { CanonicalStreamEvent, FinishReason, NormalizedUsage } from '@muxai/contracts';

export interface CollectedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface CollectedResponse {
  text: string;
  reasoning: string;
  toolCalls: CollectedToolCall[];
  usage: NormalizedUsage | null;
  finishReason: FinishReason;
}

/** Turn a canonical stream into a complete response. Throws the stream's error, if any. */
export async function collectChat(
  events: AsyncIterable<CanonicalStreamEvent>,
): Promise<CollectedResponse> {
  let text = '';
  let reasoning = '';
  let usage: NormalizedUsage | null = null;
  let finishReason: FinishReason | null = null;
  const calls = new Map<number, CollectedToolCall>();

  for await (const event of events) {
    switch (event.type) {
      case 'text_delta':
        text += event.text;
        break;
      case 'reasoning_delta':
        reasoning += event.text;
        break;
      case 'tool_call_delta': {
        const call = calls.get(event.index) ?? { id: '', name: '', arguments: '' };
        if (event.id) call.id = event.id;
        if (event.name) call.name = event.name;
        call.arguments += event.argumentsDelta ?? '';
        calls.set(event.index, call);
        break;
      }
      case 'usage':
        usage = event.usage;
        break;
      case 'finish':
        finishReason = event.reason;
        break;
      case 'error':
        throw event.error;
      case 'start':
        break;
    }
  }
  if (finishReason === null) {
    throw new GatewayError('upstream_error', 'The model provider ended the response unexpectedly.');
  }
  const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  return { text, reasoning, toolCalls, usage, finishReason };
}
