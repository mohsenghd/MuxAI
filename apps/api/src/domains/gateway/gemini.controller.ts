import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Param,
  Post,
  Query,
  Res,
  UseFilters,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import { GatewayError } from '@muxai/contracts';
import type { Principal } from '@muxai/contracts';
import {
  collectChat,
  GeminiStreamSerializer,
  parseGeminiRequest,
  toGeminiModel,
  toGeminiResponse,
} from '@muxai/gateway';
import { ApiKeyAuth, CurrentPrincipal } from '../../common/auth/decorators.ts';
import { CatalogService } from './catalog.service.ts';
import { GeminiErrorFilter } from './dialect-errors.ts';
import { idempotencyKeyOf } from './idempotency.service.ts';
import { OrchestratorService } from './orchestrator.service.ts';
import { beginRequest, reportIgnored, streamEvents } from './sse.ts';

/** Gemini generateContent dialect. The key is accepted in `x-goog-api-key` (preferred) or `?key=`. */
@ApiKeyAuth()
@UseFilters(GeminiErrorFilter)
@Controller('v1beta/models')
export class GeminiController {
  private readonly logger = new Logger('GeminiController');

  constructor(
    private readonly orchestrator: OrchestratorService,
    private readonly catalog: CatalogService,
  ) {}

  @Get()
  async models(
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ models: Record<string, unknown>[] }> {
    const models = await this.catalog.listModels(principal);
    return {
      models: models
        .filter(({ prices, kind }) => prices !== null && kind === 'CHAT')
        .map(toGeminiModel),
    };
  }

  @Get('*')
  async model(
    @Param('*') id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<Record<string, unknown>> {
    const { models } = await this.models(principal);
    const model = models.find(({ name }) => name === `models/${id}`);
    if (!model) throw new GatewayError('model_not_found', 'The requested model does not exist.');
    return model;
  }

  /** `{model}:generateContent` or `{model}:streamGenerateContent`. Model IDs may contain `/` and `:`. */
  @Post('*')
  @HttpCode(200)
  async generate(
    @Param('*') target: string,
    @Query('alt') alt: string | undefined,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { requestId, signal } = beginRequest(reply);
    const at = target.lastIndexOf(':');
    const method = target.slice(at + 1);
    if (at < 1 || (method !== 'generateContent' && method !== 'streamGenerateContent')) {
      throw new GatewayError(
        'model_not_found',
        'Unknown method. Use generateContent or streamGenerateContent.',
      );
    }
    // Without `alt=sse` Google answers a streaming call with one JSON array.
    const stream = method === 'streamGenerateContent' && alt === 'sse';
    const { request, ignoredParameters } = parseGeminiRequest(target.slice(0, at), body, stream);
    reportIgnored(reply, ignoredParameters);
    const events = this.orchestrator.chat({
      request,
      principal,
      requestId,
      funding: 'wallet',
      surface: 'api',
      dialect: 'gemini',
      signal,
      ...idempotencyKeyOf(reply, principal, `${target}?alt=${alt ?? ''}`),
      deliversPartialContent: stream,
      onIgnored: (names) => reportIgnored(reply, names),
    });
    const identity = { id: nanoid(24), model: request.model };
    if (!stream) {
      const response = toGeminiResponse(identity, await collectChat(events));
      await reply.send(method === 'generateContent' ? response : [response]);
      return;
    }
    const serializer = new GeminiStreamSerializer(identity);
    await streamEvents(
      reply,
      events,
      (event) => serializer.serialize(event),
      (message) => this.logger.error(message),
    );
  }
}
