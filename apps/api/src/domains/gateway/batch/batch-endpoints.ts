// What a batch item can be sent to, and how it runs: the same parsers, serializers and charging
// sequence as the synchronous endpoint.
import { nanoid } from 'nanoid';
import type { ApiKeyPrincipal, CanonicalChatRequest } from '@muxai/contracts';
import {
  collectChat,
  parseAnthropicMessagesRequest,
  parseOpenAiChatRequest,
  parseOpenAiEmbeddingRequest,
  parseOpenAiResponsesRequest,
  toAnthropicMessage,
  toOpenAiChatCompletion,
  toOpenAiEmbeddingResponse,
  toOpenAiResponse,
  type CollectedResponse,
} from '@muxai/gateway';
import type { OrchestratorService } from '../orchestrator.service.ts';
import type { RequestDescription } from '../request-log.service.ts';

export const BATCH_ENDPOINTS = [
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/embeddings',
] as const;
export type BatchEndpoint = (typeof BATCH_ENDPOINTS)[number];

export interface BatchCall {
  principal: ApiKeyPrincipal;
  requestId: string;
  signal: AbortSignal;
}
type Run = (orchestrator: OrchestratorService, call: BatchCall) => Promise<unknown>;

const COMMON = { funding: 'wallet', surface: 'batch' } as const;

function chat(
  dialect: RequestDescription['dialect'],
  request: CanonicalChatRequest,
  render: (response: CollectedResponse) => unknown,
): Run {
  return async (orchestrator, call) =>
    render(
      await collectChat(
        orchestrator.chat({ ...COMMON, ...call, dialect, request, deliversPartialContent: false }),
      ),
    );
}

/** Throws GatewayError for a body the endpoint would refuse. */
export function prepareBatchItem(endpoint: BatchEndpoint, body: unknown): Run {
  const id = nanoid(24);
  const created = Math.floor(Date.now() / 1_000);
  switch (endpoint) {
    case '/v1/chat/completions': {
      const { request } = parseOpenAiChatRequest(body);
      return chat('openai_chat', request, (response) =>
        toOpenAiChatCompletion({ id: `chatcmpl-${id}`, created, model: request.model }, response),
      );
    }
    case '/v1/responses': {
      const { request, echo } = parseOpenAiResponsesRequest(body);
      return chat('openai_responses', request, (response) =>
        toOpenAiResponse({ id, created, model: request.model, echo }, response),
      );
    }
    case '/v1/messages': {
      const { request } = parseAnthropicMessagesRequest(body);
      return chat('anthropic_messages', request, (response) =>
        toAnthropicMessage({ id: `msg_${id}`, model: request.model }, response),
      );
    }
    case '/v1/embeddings': {
      const { request, encoding } = parseOpenAiEmbeddingRequest(body);
      return async (orchestrator, call) => {
        const { embeddings, usage } = await orchestrator.embed(request, {
          ...COMMON,
          ...call,
          dialect: 'openai_embeddings',
        });
        return toOpenAiEmbeddingResponse(request.model, embeddings, usage, encoding);
      };
    }
  }
}
