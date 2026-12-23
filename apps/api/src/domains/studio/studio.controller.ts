// `/api/studio/*` (session cookie). See packages/contracts/src/http/studio.ts for the surface.
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
// Adds request.file() to the FastifyRequest type.
import type {} from '@fastify/multipart';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  imageEditSchema,
  mediaRequestSchema,
  transcriptionQuerySchema,
  type MediaRequestInput,
  type TranscriptionQuery,
  assistantInputSchema,
  updateDocumentSchema,
  visibilitySchema,
  type AssistantInput,
  type UpdateDocument,
  type Visibility,
  compareEstimateSchema,
  createConversationSchema,
  formatNanoUsd,
  pageQuerySchema,
  playgroundRequestSchema,
  regenerateSchema,
  sendMessageSchema,
  temporaryChatSchema,
  updateConversationSchema,
  type CompareEstimate,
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
import { AssistantsService } from './assistants.service.ts';
import { AttachmentsService } from './attachments.service.ts';
import { DocumentsService } from './documents.service.ts';
import { MediaService } from './media.service.ts';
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
    private readonly assistants: AssistantsService,
    private readonly documents: DocumentsService,
    private readonly media: MediaService,
  ) {}

  @Get('media/models')
  async mediaModels(@CurrentPrincipal() principal: Principal) {
    return { data: await this.media.available(asSession(principal)) };
  }

  @Post('media/estimate')
  @HttpCode(200)
  async mediaEstimate(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(mediaRequestSchema)) body: MediaRequestInput,
  ) {
    return { data: { maxCost: formatNanoUsd(await this.media.estimate(asSession(principal), body)) } };
  }

  @Get('media/jobs')
  async mediaJobs(
    @CurrentPrincipal() principal: Principal,
    @Query('operation', new ZodPipe(z.enum(['image', 'speech', 'transcription', 'video']).optional()))
    operation?: 'image' | 'speech' | 'transcription' | 'video',
  ) {
    return { data: await this.media.list(asSession(principal), operation) };
  }

  @Post('media/jobs')
  async createMediaJob(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(mediaRequestSchema)) body: MediaRequestInput,
  ) {
    return { data: await this.media.create(asSession(principal), body) };
  }

  @Post('media/image-edits')
  async editImage(@CurrentPrincipal() principal: Principal, @Req() request: FastifyRequest) {
    const part = await request.file();
    if (!part) throw AppError.badRequest('FILE_REQUIRED', 'A file is required');
    const body = await part.toBuffer();
    // Text fields are sent before the file, so they have arrived by now.
    const fields = Object.fromEntries(
      Object.entries(part.fields).flatMap(([name, field]) =>
        field && !Array.isArray(field) && field.type === 'field' ? [[name, field.value]] : [],
      ),
    );
    const edit = new ZodPipe(imageEditSchema).transform(fields);
    return { data: await this.media.editImage(asSession(principal), edit, part.filename, body) };
  }

  @Post('media/transcriptions')
  async transcribe(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(transcriptionQuerySchema)) query: TranscriptionQuery,
    @Req() request: FastifyRequest,
  ) {
    const part = await request.file();
    if (!part) throw AppError.badRequest('FILE_REQUIRED', 'A file is required');
    const body = await part.toBuffer();
    return { data: await this.media.transcribe(asSession(principal), query, part.filename, body) };
  }

  @Post('media/jobs/:id/cancel')
  async cancelMediaJob(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.media.cancel(asSession(principal), id) };
  }

  @Delete('media/jobs/:id')
  async removeMediaJob(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.media.remove(asSession(principal), id) };
  }

  @Get('media/jobs/:id/files/:index')
  async mediaFile(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('index', new ZodPipe(z.coerce.number().int().min(0).max(20))) index: number,
    @Query('inline') inline?: string,
  ) {
    return { data: await this.media.fileLink(asSession(principal), id, index, inline !== undefined) };
  }

  @Get('assistants')
  async listAssistants(@CurrentPrincipal() principal: Principal) {
    return { data: await this.assistants.list(asSession(principal)) };
  }

  @Post('assistants')
  async createAssistant(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(assistantInputSchema)) body: AssistantInput,
  ) {
    return { data: await this.assistants.create(asSession(principal), body) };
  }

  @Put('assistants/:id')
  async updateAssistant(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(assistantInputSchema)) body: AssistantInput,
  ) {
    return { data: await this.assistants.update(asSession(principal), id, body) };
  }

  @Delete('assistants/:id')
  async removeAssistant(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.assistants.remove(asSession(principal), id) };
  }

  @Get('documents')
  async listDocuments(@CurrentPrincipal() principal: Principal) {
    return { data: await this.documents.list(asSession(principal)) };
  }

  @Post('documents')
  async uploadDocument(
    @CurrentPrincipal() principal: Principal,
    @Query('visibility', new ZodPipe(visibilitySchema.default('PRIVATE'))) visibility: Visibility,
    @Req() request: FastifyRequest,
  ) {
    const part = await request.file();
    if (!part) throw AppError.badRequest('FILE_REQUIRED', 'A file is required');
    const body = await part.toBuffer();
    return { data: await this.documents.upload(asSession(principal), part.filename, body, visibility) };
  }

  @Patch('documents/:id')
  async shareDocument(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(updateDocumentSchema)) body: UpdateDocument,
  ) {
    return { data: await this.documents.share(asSession(principal), id, body.visibility) };
  }

  @Post('documents/:id/retry')
  async retryDocument(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.documents.retry(asSession(principal), id) };
  }

  @Get('documents/:id/download')
  async documentLink(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.documents.downloadLink(asSession(principal), id) };
  }

  @Delete('documents/:id')
  async removeDocument(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { data: await this.documents.remove(asSession(principal), id) };
  }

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

  @Post('compare/estimate')
  @HttpCode(200)
  async compareEstimate(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(compareEstimateSchema)) body: CompareEstimate,
  ) {
    return { data: await this.chat.compareEstimate(asSession(principal), body) };
  }

  @Post('compare/run')
  async compare(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(playgroundRequestSchema)) body: PlaygroundRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const signal = abortOnClose(reply);
    await sendEventStream(reply, await this.chat.playground(asSession(principal), body, signal, 'studio_compare'));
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
