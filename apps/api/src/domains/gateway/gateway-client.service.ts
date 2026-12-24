import { Injectable } from '@nestjs/common';
import type {
  CanonicalChatRequest,
  CanonicalEmbeddingRequest,
  CanonicalEmbeddingResult,
  CanonicalMediaRequest,
  CanonicalMediaResult,
  CanonicalStreamEvent,
  Funding,
  GatewayCallOptions,
  GatewayClient,
  MediaCallOptions,
  ListedModel,
  NanoUsd,
  Principal,
  SupplySurface,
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

  embed(
    req: CanonicalEmbeddingRequest,
    principal: Principal,
    opts: GatewayCallOptions,
  ): Promise<CanonicalEmbeddingResult> {
    return this.orchestrator.embed(req, {
      principal,
      requestId: opts.requestId,
      funding: opts.funding,
      surface: opts.surface ?? 'studio_assistant',
      dialect: 'internal',
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  media(
    req: CanonicalMediaRequest,
    principal: Principal,
    opts: MediaCallOptions,
  ): Promise<CanonicalMediaResult> {
    return this.orchestrator.media(req, {
      principal,
      requestId: opts.requestId,
      funding: opts.funding,
      surface: opts.surface ?? 'studio_media',
      dialect: 'internal',
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });
  }

  estimateMedia(
    req: CanonicalMediaRequest,
    principal: Principal,
    funding: Funding,
  ): Promise<NanoUsd> {
    return this.orchestrator.estimateMedia(req, principal, funding);
  }

  async listModels(
    principal: Principal,
    { surface }: { surface?: SupplySurface } = {},
  ): Promise<ListedModel[]> {
    const models = await this.catalog.listModels(principal);
    const unavailable = surface
      ? await this.orchestrator.unavailableModels(models, principal.workspaceId, surface)
      : null;
    return models.map(({ createdAt: _createdAt, kind: _kind, ...descriptor }) => {
      const why = unavailable?.get(descriptor.id);
      return why ? { ...descriptor, unavailable: why } : descriptor;
    });
  }

  estimate(req: CanonicalChatRequest, principal: Principal, funding: Funding): Promise<NanoUsd> {
    return this.orchestrator.estimate(req, principal, funding);
  }
}
