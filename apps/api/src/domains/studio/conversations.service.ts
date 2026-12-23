// Conversation history. Every query carries the workspace AND the owning user, so anything else
// is indistinguishable from missing.
import { Injectable } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import type {
  ApiPage,
  ConversationDetailDto,
  ConversationDto,
  CreateConversation,
  PageQuery,
  SessionPrincipal,
  UpdateConversation,
} from '@muxai/contracts';
import { PrismaService } from '../../common/prisma.service.ts';
import { AttachmentsService } from './attachments.service.ts';
import { AssistantsService } from './assistants.service.ts';
import { KnowledgeService } from './knowledge.service.ts';
import { citationRefs, toAttachmentDto, toConversationDto, toMessageDto } from './mappers.ts';
import { StudioModelsService } from './models.service.ts';

export const ownerOf = (principal: SessionPrincipal) => ({
  workspaceId: principal.workspaceId,
  userId: principal.userId,
});

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly models: StudioModelsService,
    private readonly attachments: AttachmentsService,
    private readonly assistants: AssistantsService,
    private readonly knowledge: KnowledgeService,
  ) {}

  async list(principal: SessionPrincipal, query: PageQuery): Promise<ApiPage<ConversationDto>> {
    const rows = await this.prisma.client.studioConversation.findMany({
      where: ownerOf(principal),
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, query.limit);
    return {
      data: page.map(toConversationDto),
      nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async create(principal: SessionPrincipal, input: CreateConversation): Promise<ConversationDto> {
    const assistant = input.assistantId ? await this.assistants.require(principal, input.assistantId) : null;
    if (assistant) await this.assistants.requirePlan(principal, assistant.tools);
    const model = assistant?.model ?? input.model;
    await this.models.require(principal, model);
    const row = await this.prisma.client.studioConversation.create({
      data: {
        ...ownerOf(principal),
        model,
        assistantId: assistant?.id ?? null,
        title: input.title ?? '',
        systemInstructions: input.systemInstructions?.trim() || null,
      },
    });
    return toConversationDto(row);
  }

  async get(principal: SessionPrincipal, id: string): Promise<ConversationDetailDto> {
    const row = await this.prisma.client.studioConversation.findFirst({
      where: { id, ...ownerOf(principal) },
      include: {
        messages: { orderBy: { seq: 'asc' }, include: { attachments: { orderBy: { createdAt: 'asc' } } } },
        attachments: { where: { messageId: null }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!row) throw AppError.notFound();
    return {
      ...toConversationDto(row),
      messages: await Promise.all(
        row.messages.map(async (message) =>
          toMessageDto(message, await this.knowledge.citations(principal, citationRefs(message.citations))),
        ),
      ),
      pendingAttachments: row.attachments.map(toAttachmentDto),
    };
  }

  async update(principal: SessionPrincipal, id: string, input: UpdateConversation): Promise<ConversationDto> {
    if (input.model !== undefined) await this.models.require(principal, input.model);
    const where = { id, ...ownerOf(principal) };
    const { count } = await this.prisma.client.studioConversation.updateMany({
      where,
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.systemInstructions !== undefined
          ? { systemInstructions: input.systemInstructions?.trim() || null }
          : {}),
      },
    });
    if (count === 0) throw AppError.notFound();
    return toConversationDto(await this.prisma.client.studioConversation.findFirstOrThrow({ where }));
  }

  async remove(principal: SessionPrincipal, id: string): Promise<{ id: string }> {
    const where = { id, ...ownerOf(principal) };
    const row = await this.prisma.client.studioConversation.findFirst({
      where,
      include: { attachments: { select: { objectId: true } } },
    });
    if (!row) throw AppError.notFound();
    // Messages and attachment rows cascade; the stored files are removed afterwards.
    await this.prisma.client.studioConversation.deleteMany({ where });
    await this.attachments.deleteObjects(principal, row.attachments);
    return { id };
  }
}
