import { Body, Controller, HttpCode, Logger, Post, Res, UseFilters } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import type { Principal } from '@muxai/contracts';
import {
  AnthropicStreamSerializer,
  collectChat,
  parseAnthropicMessagesRequest,
  toAnthropicMessage,
} from '@muxai/gateway';
import { ApiKeyAuth, CurrentPrincipal } from '../../common/auth/decorators.ts';
import { AnthropicErrorFilter } from './dialect-errors.ts';
import { idempotencyKeyOf } from './idempotency.service.ts';
import { OrchestratorService } from './orchestrator.service.ts';
import { beginRequest, reportIgnored, streamEvents } from './sse.ts';

/** Anthropic Messages dialect. The key is accepted in `x-api-key` or `Authorization: Bearer`. */
@ApiKeyAuth()
@UseFilters(AnthropicErrorFilter)
@Controller('v1/messages')
export class AnthropicController {
  private readonly logger = new Logger('AnthropicController');

  constructor(private readonly orchestrator: OrchestratorService) {}

  @Post()
  @HttpCode(200)
  async create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { requestId, signal } = beginRequest(reply);
    const { request, ignoredParameters } = parseAnthropicMessagesRequest(body);
    reportIgnored(reply, ignoredParameters);
    const events = this.orchestrator.chat({
      request,
      principal,
      requestId,
      funding: 'wallet',
      surface: 'api',
      dialect: 'anthropic_messages',
      signal,
      ...idempotencyKeyOf(reply, principal, '/v1/messages'),
      deliversPartialContent: request.stream,
      onIgnored: (names) => reportIgnored(reply, names),
    });
    const identity = { id: `msg_${nanoid(24)}`, model: request.model };
    if (!request.stream) {
      await reply.send(toAnthropicMessage(identity, await collectChat(events)));
      return;
    }
    const serializer = new AnthropicStreamSerializer(identity);
    await streamEvents(
      reply,
      events,
      (event) => serializer.serialize(event),
      (message) => this.logger.error(message),
    );
  }
}
