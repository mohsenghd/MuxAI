import { Injectable } from '@nestjs/common';
import { AppError, type SessionPrincipal, type UpdateWorkspaceRequest, type WorkspaceDto } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditService } from '../audit/audit.service.ts';
import { fromAllowedModels, toAllowedModels } from '../model-access.ts';

@Injectable()
export class WorkspaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async get(workspaceId: string): Promise<WorkspaceDto> {
    const row = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      include: { reseller: { select: { name: true } } },
    });
    if (!row) throw AppError.notFound('Workspace not found');
    return {
      id: row.id,
      name: row.name,
      isReseller: row.isReseller,
      resellerName: row.reseller?.name ?? null,
      allowedModels: toAllowedModels(row),
      createdAt: row.createdAt.toISOString(),
    };
  }

  async update(workspaceId: string, principal: SessionPrincipal, input: UpdateWorkspaceRequest): Promise<WorkspaceDto> {
    await this.prisma.client.$transaction(async (tx) => {
      await tx.workspace.update({
        where: { id: workspaceId },
        data: {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.allowedModels === undefined ? {} : fromAllowedModels(input.allowedModels)),
        },
      });
      await this.audit.recordIn(tx, {
        principal,
        workspaceId,
        action: 'workspace.updated',
        targetType: 'workspace',
        targetId: workspaceId,
        metadata: { ...input },
      });
    });
    return this.get(workspaceId);
  }
}
