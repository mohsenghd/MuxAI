import { Body, Controller, Get, HttpCode, Logger, Post, Res, UseFilters } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import type { Principal } from '@muxai/contracts';
import {
  collectChat,
  OpenAiChatStreamSerializer,
  parseOpenAiChatRequest,
  parseOpenAiEmbeddingRequest,
  toOpenAiChatCompletion,
  toOpenAiEmbeddingResponse,
  toOpenAiModel,
  type CompletionIdentity,
} from '@muxai/gateway';
import { ApiKeyAuth, CurrentPrincipal } from '../../common/auth/decorators.ts';
import { CatalogService } from './catalog.service.ts';
import { OpenAiErrorFilter } from './dialect-errors.ts';
import { OrchestratorService } from './orchestrator.service.ts';
import { beginRequest, reportIgnored, streamEvents } from './sse.ts';

@ApiKeyAuth()
@UseFilters(OpenAiErrorFilter)
@Controller('v1')
export class OpenAiController {
  private readonly logger = new Logger('OpenAiController');

  constructor(
    private readonly orchestrator: OrchestratorService,
    private readonly catalog: CatalogService,
  ) {}

  /** Only models the key can actually be charged for; an unpriced model would be refused. */
  @Get('models')
  async models(@CurrentPrincipal() principal: Principal): Promise<Record<string, unknown>> {
    const models = await this.catalog.listModels(principal);
    return {
      object: 'list',
      data: models.filter((model) => model.prices !== null).map(toOpenAiModel),
    };
  }

  @Post('chat/completions')
  @HttpCode(200)
  async chatCompletions(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { requestId, signal } = beginRequest(reply);
    const { request, includeUsage, ignoredParameters } = parseOpenAiChatRequest(body);
    reportIgnored(reply, ignoredParameters);
    const events = this.orchestrator.chat({
      request,
      principal,
      requestId,
      funding: 'wallet',
      surface: 'api',
      dialect: 'openai_chat',
      signal,
      deliversPartialContent: request.stream,
      onIgnored: (names) => reportIgnored(reply, names),
    });
    const identity: CompletionIdentity = {
      id: `chatcmpl-${nanoid(24)}`,
      created: Math.floor(Date.now() / 1000),
      model: request.model,
    };
    if (!request.stream) {
      await reply.send(toOpenAiChatCompletion(identity, await collectChat(events)));
      return;
    }
    const serializer = new OpenAiChatStreamSerializer(identity, includeUsage);
    await streamEvents(
      reply,
      events,
      (event) => serializer.serialize(event),
      (message) => this.logger.error(message),
    );
  }

  @Post('embeddings')
  @HttpCode(200)
  async embeddings(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { requestId, signal } = beginRequest(reply);
    const { request, encoding, ignoredParameters } = parseOpenAiEmbeddingRequest(body);
    reportIgnored(reply, ignoredParameters);
    const { embeddings, usage } = await this.orchestrator.embed(request, {
      principal,
      requestId,
      funding: 'wallet',
      surface: 'api',
      dialect: 'openai_embeddings',
      signal,
    });
    await reply.send(toOpenAiEmbeddingResponse(request.model, embeddings, usage, encoding));
  }
}
