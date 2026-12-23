// `/api/studio/*` (session cookie). See packages/contracts/src/http/studio.ts for the surface.
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
// Adds request.file() to the FastifyRequest type.
import type {} from '@fastify/multipart';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  AppError,
  createConversationSchema,
  formatNanoUsd,
  pageQuerySchema,
  playgroundRequestSchema,
  regenerateSchema,
  sendMessageSchema,
  temporaryChatSchema,
  updateConversationSchema,
  type CreateConversation,
  type PageQuery,
  type PlaygroundRequest,
  type Principal,
  type Regenerate,
  type SendMessage,
  type TemporaryChat,
  type UpdateConversation,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal } from '../../common/auth/decorators.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { AttachmentsService } from './attachments.service.ts';
import { ChatService } from './chat.service.ts';
import { ConversationsService } from './conversations.service.ts';
import { StudioModelsService } from './models.service.ts';
import { abortOnClose, sendEventStream } from './sse.ts';

@Controller('api/studio')
export class StudioController {
  constructor(
    private readonly models: StudioModelsService,
    private readonly conversations: ConversationsService,
    private readonly attachments: AttachmentsService,
    private readonly chat: ChatService,
  ) {}

  @Get('context')
  async context(@CurrentPrincipal() principal: Principal) {
    return { data: await this.models.context(asSession(principal)) };
  }

  @Get('conversations')
  list(@CurrentPrincipal() principal: Principal, @Query(new ZodPipe(pageQuerySchema)) query: PageQuery) {
    return this.conversations.list(asSession(principal), query);
  }

  @Post('conversations')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createConversationSchema)) body: CreateConversation,
  ) {
    return { data: await this.conversations.create(asSession(principal), body) };
  }

  @Get('conversations/:id')
  async get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.conversations.get(asSession(principal), id) };
  }

  @Patch('conversations/:id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(updateConversationSchema)) body: UpdateConversation,
  ) {
    return { data: await this.conversations.update(asSession(principal), id, body) };
  }

  @Delete('conversations/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.conversations.remove(asSession(principal), id) };
  }

  @Post('conversations/:id/messages')
  async send(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(sendMessageSchema)) body: SendMessage,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const signal = abortOnClose(reply);
    await sendEventStream(reply, await this.chat.send(asSession(principal), id, body, signal));
  }

  @Post('conversations/:id/regenerate')
  async regenerate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(regenerateSchema)) body: Regenerate,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const signal = abortOnClose(reply);
    await sendEventStream(reply, await this.chat.regenerate(asSession(principal), id, body, signal));
  }

  @Post('conversations/:id/attachments')
  async upload(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() request: FastifyRequest) {
    const part = await request.file();
    if (!part) throw AppError.badRequest('FILE_REQUIRED', 'A file is required');
    const body = await part.toBuffer();
    return { data: await this.attachments.upload(asSession(principal), id, part.filename, body) };
  }

  @Delete('attachments/:id')
  async removeAttachment(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.attachments.remove(asSession(principal), id) };
  }

  @Post('temporary/messages')
  async temporary(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(temporaryChatSchema)) body: TemporaryChat,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const signal = abortOnClose(reply);
    await sendEventStream(reply, await this.chat.temporary(asSession(principal), body, signal));
  }

  @Post('playground/estimate')
  @HttpCode(200)
  async estimate(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(playgroundRequestSchema)) body: PlaygroundRequest,
  ) {
    return { data: { maxCost: formatNanoUsd(await this.chat.estimate(asSession(principal), body)) } };
  }

  @Post('playground/run')
  async playground(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(playgroundRequestSchema)) body: PlaygroundRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const signal = abortOnClose(reply);
    await sendEventStream(reply, await this.chat.playground(asSession(principal), body, signal));
  }
}
