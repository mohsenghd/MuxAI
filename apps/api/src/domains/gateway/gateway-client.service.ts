import { Injectable } from '@nestjs/common';
import { GatewayError } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  CanonicalEmbeddingRequest,
  CanonicalEmbeddingResult,
  CanonicalStreamEvent,
  Funding,
  GatewayCallOptions,
  GatewayClient,
  ModelDescriptor,
  NanoUsd,
  Principal,
} from '@muxai/contracts';
import { CatalogService } from './catalog.service.ts';
import { OrchestratorService } from './orchestrator.service.ts';

/**
 * In-process entry for AI Studio; same sequence as `/v1`. The first `next()` throws a GatewayError
 * for failures before content; later failures are `error` events. Nothing runs, and nothing is
 * reserved, until iteration starts. Stop with `opts.signal` or by leaving the `for await` loop.
 */
@Injectable()
export class GatewayClientService implements GatewayClient {
  constructor(
    private readonly orchestrator: OrchestratorService,
    private readonly catalog: CatalogService,
  ) {}

  chat(
    req: CanonicalChatRequest,
    principal: Principal,
    opts: GatewayCallOptions,
  ): AsyncIterable<CanonicalStreamEvent> {
    return this.orchestrator.chat({
      request: req,
      principal,
      requestId: opts.requestId,
      funding: opts.funding,
      surface: opts.surface ?? 'studio_chat',
      dialect: 'internal',
      deliversPartialContent: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  async embed(
    _req: CanonicalEmbeddingRequest,
    _principal: Principal,
    _opts: GatewayCallOptions,
  ): Promise<CanonicalEmbeddingResult> {
    throw new GatewayError('capability_unsupported', 'Embeddings are not available yet.', {
      capability: 'embeddings',
    });
  }

  async listModels(principal: Principal): Promise<ModelDescriptor[]> {
    const models = await this.catalog.listModels(principal);
    return models.map(({ createdAt: _createdAt, ...descriptor }) => descriptor);
  }

  estimate(req: CanonicalChatRequest, principal: Principal, funding: Funding): Promise<NanoUsd> {
    return this.orchestrator.estimate(req, principal, funding);
  }
}
