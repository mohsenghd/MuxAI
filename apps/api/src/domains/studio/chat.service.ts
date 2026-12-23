// Turns: stored conversations (send, regenerate), temporary chat and the playground.
// Prompt and response text is never logged or audited.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError, GATEWAY_CLIENT } from '@muxai/contracts';
import type {
  CanonicalChatRequest,
  CanonicalContentPart,
  CanonicalMessage,
  GatewayClient,
  ModelDescriptor,
  NanoUsd,
  PlaygroundRequest,
  Regenerate,
  SendMessage,
  SessionPrincipal,
  StudioStreamEvent,
  TemporaryChat,
} from '@muxai/contracts';
import { Prisma, type StudioAttachment, type StudioMessage } from '@muxai/database';
import { PrismaService } from '../../common/prisma.service.ts';
import { AttachmentsService } from './attachments.service.ts';
import { ownerOf } from './conversations.service.ts';
import { textOf } from './mappers.ts';
import { StudioModelsService } from './models.service.ts';
import { DISCARD, runStream, type RunResult, type RunSink } from './stream-run.ts';

/** A generation older than this belongs to a process that died; it no longer blocks the chat. */
const STALE_STREAM_MS = 15 * 60_000;
const CHAT_MAX_OUTPUT_TOKENS = 4_096;
const TITLE_CHARS = 60;

type Turn = StudioMessage & { attachments: StudioAttachment[] };
type Events = AsyncGenerator<StudioStreamEvent, void, undefined>;

@Injectable()
export class ChatService {
  private readonly logger = new Logger('Studio');

  constructor(
    private readonly prisma: PrismaService,
    private readonly models: StudioModelsService,
    private readonly attachments: AttachmentsService,
    @Inject(GATEWAY_CLIENT) private readonly gateway: GatewayClient,
  ) {}

  async send(principal: SessionPrincipal, conversationId: string, input: SendMessage, signal: AbortSignal): Promise<Events> {
    const owner = ownerOf(principal);
    const conversation = await this.conversation(principal, conversationId);
    const model = await this.models.require(principal, input.model ?? conversation.model);
    const ids = input.attachmentIds ?? [];
    const files = ids.length
      ? await this.prisma.client.studioAttachment.findMany({
          where: { id: { in: ids }, conversationId, messageId: null, ...owner },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    if (files.length !== new Set(ids).size) throw AppError.notFound('Attachment not found');
    for (const file of files) assertUsable(file, model);
    const history = await this.history(conversationId);

    const { userMessage, answer } = await this.exclusive(() =>
      this.prisma.client.$transaction(async (tx) => {
        await this.releaseStale(tx, conversationId);
        const last = await tx.studioMessage.aggregate({ where: { conversationId }, _max: { seq: true } });
        const seq = (last._max.seq ?? 0) + 1;
        const base = { conversationId, ...owner };
        const userMessage = await tx.studioMessage.create({
          data: { ...base, seq, role: 'USER', status: 'COMPLETE', content: [{ type: 'text', text: input.text }] },
        });
        const answer = await tx.studioMessage.create({
          data: { ...base, seq: seq + 1, role: 'ASSISTANT', status: 'STREAMING', content: [], model: model.id, demo: model.demo },
        });
        const linked = await tx.studioAttachment.updateMany({
          where: { id: { in: ids }, messageId: null, ...owner },
          data: { messageId: userMessage.id },
        });
        if (linked.count !== files.length) throw AppError.conflict('ATTACHMENT_ALREADY_SENT', 'Attachment already sent');
        return { userMessage, answer };
      }),
    );

    const sink: RunSink = {
      rejected: async () => {
        // Nothing happened: the attachments become pending again and the text stays in the composer.
        await this.prisma.client.studioMessage.deleteMany({ where: { id: { in: [userMessage.id, answer.id] }, ...owner } });
      },
      finished: async (result) => {
        await this.record(principal, answer.id, model, result);
        const title = conversation.title || titleFrom(input.text, files[0]?.name);
        await this.prisma.client.studioConversation.updateMany({
          where: { id: conversationId, ...owner },
          data: { title, model: model.id, lastMessageAt: new Date() },
        });
      },
    };
    return this.guard(sink, async () => {
      const request = await this.request(principal, model, conversation.systemInstructions, [
        ...history,
        { ...userMessage, attachments: files },
      ]);
      return runStream(
        this.gateway,
        principal,
        request,
        {
          surface: 'studio_chat',
          signal,
          demo: model.demo,
          ids: { conversationId, userMessageId: userMessage.id, messageId: answer.id },
        },
        sink,
        (error) => this.internal(error),
      );
    });
  }

  async regenerate(principal: SessionPrincipal, conversationId: string, input: Regenerate, signal: AbortSignal): Promise<Events> {
    const owner = ownerOf(principal);
    const conversation = await this.conversation(principal, conversationId);
    const history = await this.history(conversationId);
    const previous = history.at(-1);
    const question = history.at(-2);
    if (!previous || previous.role !== 'ASSISTANT' || !question) {
      throw AppError.badRequest('NOTHING_TO_REGENERATE', 'There is no answer to regenerate');
    }
    const model = await this.models.require(principal, input.model ?? conversation.model);
    for (const file of question.attachments) assertUsable(file, model);

    await this.exclusive(async () => {
      await this.releaseStale(this.prisma.client, conversationId);
      const claimed = await this.prisma.client.studioMessage.updateMany({
        where: { id: previous.id, status: { not: 'STREAMING' }, ...owner },
        data: { status: 'STREAMING' },
      });
      if (claimed.count === 0) throw busy();
    });
    const restore = async (): Promise<void> => {
      await this.prisma.client.studioMessage.updateMany({
        where: { id: previous.id, ...owner },
        data: { status: previous.status === 'STREAMING' ? 'PARTIAL' : previous.status },
      });
    };
    const sink: RunSink = {
      rejected: restore,
      finished: async (result) => {
        // An attempt that produced nothing must not destroy the answer it was meant to replace.
        if (!result.text && result.status !== 'COMPLETE') return restore();
        await this.record(principal, previous.id, model, result);
        await this.prisma.client.studioConversation.updateMany({
          where: { id: conversationId, ...owner },
          data: { model: model.id, lastMessageAt: new Date() },
        });
      },
    };
    return this.guard(sink, async () => {
      const request = await this.request(principal, model, conversation.systemInstructions, history.slice(0, -1));
      return runStream(
        this.gateway,
        principal,
        request,
        {
          surface: 'studio_chat',
          signal,
          demo: model.demo,
          ids: { conversationId, userMessageId: question.id, messageId: previous.id },
        },
        sink,
        (error) => this.internal(error),
      );
    });
  }

  /** Nothing is written: no conversation, no messages, no title. */
  async temporary(principal: SessionPrincipal, input: TemporaryChat, signal: AbortSignal): Promise<Events> {
    const model = await this.models.require(principal, input.model);
    const messages: CanonicalMessage[] = [
      ...systemMessage(input.systemInstructions),
      ...input.messages.map((m): CanonicalMessage => ({ role: m.role, content: m.text })),
    ];
    return runStream(
      this.gateway,
      principal,
      { model: model.id, messages, stream: true, maxOutputTokens: chatOutputLimit(model) },
      { surface: 'studio_chat', signal, demo: model.demo, ids: NO_IDS },
      DISCARD,
      (error) => this.internal(error),
    );
  }

  async playground(principal: SessionPrincipal, input: PlaygroundRequest, signal: AbortSignal): Promise<Events> {
    const model = await this.models.require(principal, input.model);
    return runStream(
      this.gateway,
      principal,
      playgroundRequest(input),
      { surface: 'studio_playground', signal, demo: model.demo, ids: NO_IDS },
      DISCARD,
      (error) => this.internal(error),
    );
  }

  /** The most this request may cost (what would be reserved), not a prediction. */
  async estimate(principal: SessionPrincipal, input: PlaygroundRequest): Promise<NanoUsd> {
    await this.models.require(principal, input.model);
    return this.gateway.estimate(playgroundRequest(input), principal, 'subscription');
  }

  private async conversation(principal: SessionPrincipal, id: string) {
    const row = await this.prisma.client.studioConversation.findFirst({ where: { id, ...ownerOf(principal) } });
    if (!row) throw AppError.notFound();
    return row;
  }

  /** Only called after ownership of the conversation was checked. */
  private history(conversationId: string): Promise<Turn[]> {
    return this.prisma.client.studioMessage.findMany({
      where: { conversationId },
      orderBy: { seq: 'asc' },
      include: { attachments: { orderBy: { createdAt: 'asc' } } },
    });
  }

  private async releaseStale(db: Prisma.TransactionClient, conversationId: string): Promise<void> {
    await db.studioMessage.updateMany({
      where: { conversationId, status: 'STREAMING', updatedAt: { lt: new Date(Date.now() - STALE_STREAM_MS) } },
      data: { status: 'PARTIAL' },
    });
  }

  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      // P2002: the one-streaming-answer index, or the sequence number of a concurrent turn.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw busy();
      throw error;
    }
  }

  /** A failure while preparing the request (e.g. a missing file) must not leave a turn stuck. */
  private async guard(sink: RunSink, build: () => Promise<Events>): Promise<Events> {
    try {
      return await build();
    } catch (error) {
      await sink.rejected();
      throw error;
    }
  }

  private async request(
    principal: SessionPrincipal,
    model: ModelDescriptor,
    system: string | null,
    turns: Turn[],
  ): Promise<CanonicalChatRequest> {
    const messages: CanonicalMessage[] = [...systemMessage(system)];
    for (const turn of turns) {
      if (turn.status === 'STREAMING' || turn.status === 'ERROR') continue;
      const text = textOf(turn.content);
      if (turn.role === 'ASSISTANT') {
        if (text) messages.push({ role: 'assistant', content: text });
        continue;
      }
      const parts: CanonicalContentPart[] = [];
      for (const file of turn.attachments) {
        if (file.textStatus === 'EXTRACTED' && file.extractedText) {
          parts.push({ type: 'file', fileId: file.id, name: file.name, mediaType: file.mediaType, text: file.extractedText });
        } else if (file.textStatus === 'IMAGE') {
          if (model.capabilities.vision) {
            const bytes = await this.attachments.read(principal.workspaceId, file.objectId);
            parts.push({ type: 'image', base64: bytes.toString('base64'), mediaType: file.mediaType });
          } else {
            parts.push({ type: 'text', text: '[An earlier image was omitted: the selected model cannot read images.]' });
          }
        }
      }
      if (text) parts.push({ type: 'text', text });
      if (parts.length) messages.push({ role: 'user', content: parts });
    }
    return { model: model.id, messages, stream: true, maxOutputTokens: chatOutputLimit(model) };
  }

  private async record(
    principal: SessionPrincipal,
    messageId: string,
    model: ModelDescriptor,
    result: RunResult,
  ): Promise<void> {
    const { usage } = result;
    // updateMany: the conversation may have been deleted while the answer was being generated.
    await this.prisma.client.studioMessage.updateMany({
      where: { id: messageId, ...ownerOf(principal) },
      data: {
        content: result.text ? [{ type: 'text', text: result.text }] : [],
        reasoning: result.reasoning || null,
        status: result.status,
        model: model.id,
        demo: model.demo,
        inputTokens: usage?.inputTokens ?? null,
        cachedInputTokens: usage?.cachedInputTokens ?? null,
        cacheWriteTokens: usage?.cacheWriteTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        reasoningTokens: usage?.reasoningTokens ?? null,
        usageSource: usage?.source ?? null,
        chargedNanoUsd: result.charged,
        finishReason: result.finishReason,
        errorCode: result.errorCode,
      },
    });
  }

  private internal(error: unknown): void {
    this.logger.error(error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error');
  }
}

const NO_IDS = { conversationId: null, userMessageId: null, messageId: null };

const busy = () => AppError.conflict('CONVERSATION_BUSY', 'An answer is still being generated in this conversation');

function systemMessage(system: string | null | undefined): CanonicalMessage[] {
  return system?.trim() ? [{ role: 'system', content: system }] : [];
}

function chatOutputLimit(model: ModelDescriptor): number {
  return Math.min(model.maxOutputTokens ?? CHAT_MAX_OUTPUT_TOKENS, CHAT_MAX_OUTPUT_TOKENS);
}

function assertUsable(file: StudioAttachment, model: ModelDescriptor): void {
  if (file.textStatus === 'NEEDS_OCR' || file.textStatus === 'FAILED') {
    throw new AppError(422, 'ATTACHMENT_NOT_USABLE', 'This attachment has no readable text', {
      name: file.name,
      status: file.textStatus,
    });
  }
  if (file.textStatus === 'IMAGE' && !model.capabilities.vision) {
    throw new AppError(422, 'MODEL_LACKS_VISION', 'The selected model cannot read images', { model: model.id });
  }
}

function titleFrom(text: string, fileName: string | undefined): string {
  const line = text.replace(/\s+/g, ' ').trim() || fileName || '';
  const chars = [...line];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join('')}…` : line;
}

function playgroundRequest(input: PlaygroundRequest): CanonicalChatRequest {
  return {
    model: input.model,
    messages: [...systemMessage(input.system), { role: 'user', content: input.prompt }],
    stream: true,
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(input.responseFormat && input.responseFormat.type !== 'text' ? { responseFormat: input.responseFormat } : {}),
    ...(input.tools?.length ? { tools: input.tools } : {}),
  };
}
