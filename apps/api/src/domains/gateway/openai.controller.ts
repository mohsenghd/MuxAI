import type { ServerResponse } from 'node:http';
import { Body, Controller, Get, HttpCode, Logger, Post, Res, UseFilters } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import { GatewayError, REQUEST_ID_HEADER } from '@muxai/contracts';
import type { CanonicalStreamEvent, Principal } from '@muxai/contracts';
import {
  collectChat,
  OpenAiChatStreamSerializer,
  parseOpenAiChatRequest,
  toOpenAiChatCompletion,
  toOpenAiModel,
  type CompletionIdentity,
} from '@muxai/gateway';
import { ApiKeyAuth, CurrentPrincipal } from '../../common/auth/decorators.ts';
import { CatalogService } from './catalog.service.ts';
import { OpenAiErrorFilter } from './openai-error.filter.ts';
import { OrchestratorService } from './orchestrator.service.ts';

/** Names request parameters that were accepted but have no effect. */
export const IGNORED_PARAMETERS_HEADER = 'x-muxai-ignored-parameters';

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
    // Always generated here: a client-supplied value must not become a billing idempotency key.
    const requestId = `req_${nanoid(24)}`;
    void reply.header(REQUEST_ID_HEADER, requestId);
    const { request, includeUsage, ignoredParameters } = parseOpenAiChatRequest(body);
    if (ignoredParameters.length > 0)
      void reply.header(IGNORED_PARAMETERS_HEADER, ignoredParameters.join(','));

    const gone = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) gone.abort();
    });
    const events = this.orchestrator.chat({
      request,
      principal,
      requestId,
      funding: 'wallet',
      surface: 'api',
      dialect: 'openai_chat',
      signal: gone.signal,
      deliversPartialContent: request.stream,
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
    // Resolves when content is about to start; earlier failures throw and get a real HTTP status.
    const first = await events.next();
    if (first.done) {
      reply.hijack(); // the client left before any content; there is nobody to answer
      return;
    }
    await this.writeStream(
      reply,
      events,
      first,
      new OpenAiChatStreamSerializer(identity, includeUsage),
    );
  }

  private async writeStream(
    reply: FastifyReply,
    events: AsyncGenerator<CanonicalStreamEvent, void, undefined>,
    first: IteratorResult<CanonicalStreamEvent, void>,
    serializer: OpenAiChatStreamSerializer,
  ): Promise<void> {
    reply.hijack();
    const { raw } = reply;
    // Headers set by hooks (CORS, security, request ID) live on `reply`, not on the raw response.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) raw.setHeader(name, value);
    }
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    try {
      for (let step = first; !step.done; step = await events.next()) {
        const frame = serializer.serialize(step.value);
        if (frame !== '' && !(await write(raw, frame))) break;
      }
    } catch (error) {
      this.logger.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
      const internal = new GatewayError('internal_error', 'Internal server error.');
      await write(raw, serializer.serialize({ type: 'error', error: internal }));
    } finally {
      // Settles if the loop was left early.
      await events.return().catch(() => undefined);
      raw.end();
    }
  }
}

/** Respects backpressure. False when the client is gone. */
async function write(raw: ServerResponse, frame: string): Promise<boolean> {
  if (raw.destroyed) return false;
  if (raw.write(frame)) return true;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      raw.off('drain', done);
      raw.off('close', done);
      resolve();
    };
    raw.on('drain', done);
    raw.on('close', done);
  });
  return !raw.destroyed;
}
