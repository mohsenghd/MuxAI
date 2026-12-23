// The per-answer cost limit is applied before every model call, not only the first.
import { describe, expect, it } from 'vitest';
import type { CanonicalChatRequest, CanonicalStreamEvent, GatewayClient, Principal } from '@muxai/contracts';
import { runAssistant } from '../../src/domains/studio/assistant-run.ts';
import type { KnowledgeService } from '../../src/domains/studio/knowledge.service.ts';

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, requests: 1, source: 'provider' };

describe('assistant cost limit', () => {
  it('ends the answer before the step that could pass it', async () => {
    let calls = 0;
    const gateway = {
      estimate: async () => 5n,
      chat: async function* () {
        calls += 1;
        yield { type: 'tool_call_delta', index: 0, id: `c${calls}`, name: 'calculator', argumentsDelta: '{"expression":"1+1"}' };
        yield { type: 'usage', usage, charged: 4n };
        yield { type: 'finish', reason: 'tool_calls' };
      },
    } as unknown as GatewayClient;
    const request = { model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as CanonicalChatRequest;
    const run = async (maxCost: bigint) => {
      calls = 0;
      const seen: CanonicalStreamEvent['type'][] = [];
      let code: string | undefined;
      try {
        const events = runAssistant(
          { gateway, knowledge: {} as KnowledgeService },
          {} as Principal as never,
          { tools: ['calculator'], maxSteps: 8, documentIds: null, maxCost },
          request,
          new AbortController().signal,
        );
        for await (const event of events) seen.push(event.type as CanonicalStreamEvent['type']);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      return { calls, code };
    };
    // Steps cost 4 and reserve 5: a limit of 12 allows two calls (4 + 4) and refuses the third.
    expect(await run(12n)).toEqual({ calls: 2, code: 'ASSISTANT_COST_LIMIT' });
    expect(await run(4n)).toEqual({ calls: 0, code: 'ASSISTANT_COST_LIMIT' });
  });
});
