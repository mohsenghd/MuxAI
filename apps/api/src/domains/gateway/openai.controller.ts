import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Param,
  Post,
  Res,
  UseFilters,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import { GatewayError } from '@muxai/contracts';
import type { Principal } from '@muxai/contracts';
import {
  collectChat,
  OpenAiChatStreamSerializer,
  OpenAiResponsesStreamSerializer,
  parseOpenAiChatRequest,
  parseOpenAiEmbeddingRequest,
  parseOpenAiResponsesRequest,
  toOpenAiChatCompletion,
  toOpenAiEmbeddingResponse,
  toOpenAiModel,
  toOpenAiResponse,
  type CompletionIdentity,
} from '@muxai/gateway';
import { ApiKeyAuth, CurrentPrincipal } from '../../common/auth/decorators.ts';
import { CatalogService } from './catalog.service.ts';
import { OpenAiErrorFilter } from './dialect-errors.ts';
import { idempotencyKeyOf } from './idempotency.service.ts';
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

  /** Only models a key can use here: unpriced ones are refused, media models have no endpoint. */
  @Get('models')
  async models(@CurrentPrincipal() principal: Principal): Promise<Record<string, unknown>> {
    const models = await this.catalog.listModels(principal);
    return {
      object: 'list',
      data: models
        .filter(({ prices, media }) => prices !== null && media === null)
        .map(toOpenAiModel),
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
      ...idempotencyKeyOf(reply, principal, '/v1/chat/completions'),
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

  @Get('models/*')
  async model(
    @Param('*') id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<Record<string, unknown>> {
    const { data } = (await this.models(principal)) as { data: { id: string }[] };
    const model = data.find((entry) => entry.id === id);
    if (!model) {
      throw new GatewayError('model_not_found', 'The requested model does not exist.', {
        param: 'model',
      });
    }
    return model;
  }

  @Post('responses')
  @HttpCode(200)
  async responses(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { requestId, signal } = beginRequest(reply);
    const { request, echo, ignoredParameters } = parseOpenAiResponsesRequest(body);
    reportIgnored(reply, ignoredParameters);
    const events = this.orchestrator.chat({
      request,
      principal,
      requestId,
      funding: 'wallet',
      surface: 'api',
      dialect: 'openai_responses',
      signal,
      ...idempotencyKeyOf(reply, principal, '/v1/responses'),
      deliversPartialContent: request.stream,
      onIgnored: (names) => reportIgnored(reply, names),
    });
    const identity = {
      id: nanoid(24),
      created: Math.floor(Date.now() / 1000),
      model: request.model,
      echo,
    };
    if (!request.stream) {
      await reply.send(toOpenAiResponse(identity, await collectChat(events)));
      return;
    }
    const serializer = new OpenAiResponsesStreamSerializer(identity);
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
      ...idempotencyKeyOf(reply, principal, '/v1/embeddings'),
    });
    await reply.send(toOpenAiEmbeddingResponse(request.model, embeddings, usage, encoding));
  }
}
