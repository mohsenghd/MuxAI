// Custom assistants: named presets, private or shared with the workspace.
import { Injectable } from '@nestjs/common';
import { AppError, formatNanoUsd, parseNanoUsd } from '@muxai/contracts';
import type { AssistantDto, AssistantInput, AssistantTool, SessionPrincipal } from '@muxai/contracts';
import type { StudioAssistant } from '@muxai/database';
import { PrismaService } from '../../common/prisma.service.ts';
import { mayManage, readableBy } from './access.ts';
import { StudioModelsService } from './models.service.ts';

const MAX_LISTED = 200;

export interface LoadedAssistant extends StudioAssistant {
  /** Only the documents this member may read. */
  documents: { document: { id: string; name: string } }[];
  /** Whether any document is attached, readable or not. */
  _count: { documents: number };
}

@Injectable()
export class AssistantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly models: StudioModelsService,
  ) {}

  async list(principal: SessionPrincipal): Promise<AssistantDto[]> {
    const rows = await this.prisma.client.studioAssistant.findMany({
      where: readableBy(principal),
      include: include(principal),
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: MAX_LISTED,
    });
    return rows.map((row) => toDto(row, principal));
  }

  async require(principal: SessionPrincipal, id: string): Promise<LoadedAssistant> {
    const row = await this.prisma.client.studioAssistant.findFirst({
      where: { id, ...readableBy(principal) },
      include: include(principal),
    });
    if (!row) throw new AppError(404, 'ASSISTANT_NOT_AVAILABLE', 'This assistant is not available to you');
    return row;
  }

  async create(principal: SessionPrincipal, input: AssistantInput): Promise<AssistantDto> {
    const documentIds = await this.check(principal, input);
    const row = await this.prisma.client.studioAssistant.create({
      data: {
        ...data(input),
        workspaceId: principal.workspaceId,
        ownerUserId: principal.userId,
        documents: { create: documentIds.map((documentId) => ({ documentId, workspaceId: principal.workspaceId })) },
      },
      include: include(principal),
    });
    return toDto(row, principal);
  }

  async update(principal: SessionPrincipal, id: string, input: AssistantInput): Promise<AssistantDto> {
    await this.manageable(principal, id);
    const documentIds = await this.check(principal, input);
    const row = await this.prisma.client.studioAssistant.update({
      where: { id, workspaceId: principal.workspaceId },
      data: {
        ...data(input),
        documents: {
          deleteMany: {},
          create: documentIds.map((documentId) => ({ documentId, workspaceId: principal.workspaceId })),
        },
      },
      include: include(principal),
    });
    return toDto(row, principal);
  }

  async remove(principal: SessionPrincipal, id: string): Promise<{ id: string }> {
    await this.manageable(principal, id);
    await this.prisma.client.studioAssistant.deleteMany({ where: { id, workspaceId: principal.workspaceId } });
    return { id };
  }

  private async manageable(principal: SessionPrincipal, id: string): Promise<void> {
    const row = await this.require(principal, id);
    if (!mayManage(principal, row)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the owner or a workspace admin may change this');
    }
  }

  /** What using an assistant takes from the plan. */
  async requirePlan(principal: SessionPrincipal, tools: string[]): Promise<void> {
    await this.models.requireTool(
      principal,
      'assistants',
      ...(tools.includes('knowledge_search') ? (['knowledge'] as const) : []),
    );
  }

  /** The model and every attached document must be usable by the author. */
  private async check(principal: SessionPrincipal, input: AssistantInput): Promise<string[]> {
    const ids = input.tools.includes('knowledge_search') ? [...new Set(input.documentIds)] : [];
    if (ids.length) {
      const found = await this.prisma.client.studioDocument.count({
        where: { id: { in: ids }, ...readableBy(principal) },
      });
      if (found !== ids.length) throw AppError.notFound('Document not found');
    }
    await this.requirePlan(principal, input.tools);
    const model = await this.models.require(principal, input.model);
    if (input.tools.length && !model.capabilities.tools) {
      throw AppError.badRequest('MODEL_LACKS_TOOLS', 'The selected model cannot use tools');
    }
    return ids;
  }
}

const include = (principal: SessionPrincipal) => ({
  documents: {
    where: { document: readableBy(principal) },
    select: { document: { select: { id: true, name: true } } },
  },
  _count: { select: { documents: true } },
});

function data(input: AssistantInput) {
  return {
    name: input.name,
    description: input.description,
    instructions: input.instructions,
    model: input.model,
    temperature: input.temperature,
    maxOutputTokens: input.maxOutputTokens,
    tools: input.tools,
    maxSteps: input.maxSteps,
    maxCostNanoUsd: input.maxCostPerRun === null ? null : parseNanoUsd(input.maxCostPerRun),
    visibility: input.visibility,
  };
}

function toDto(row: LoadedAssistant, principal: SessionPrincipal): AssistantDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    model: row.model,
    temperature: row.temperature,
    maxOutputTokens: row.maxOutputTokens,
    tools: row.tools as AssistantTool[],
    maxSteps: row.maxSteps,
    maxCostPerRun: row.maxCostNanoUsd === null ? null : formatNanoUsd(row.maxCostNanoUsd),
    visibility: row.visibility,
    documents: row.documents.map((d) => d.document),
    canManage: mayManage(principal, row),
    createdAt: row.createdAt.toISOString(),
  };
}
