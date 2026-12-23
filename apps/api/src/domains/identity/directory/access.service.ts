import { Injectable } from '@nestjs/common';
import { principalActor, type AccessPort, type ModelAccess, type Principal } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { intersectAllowedModels, toAllowedModels } from '../model-access.ts';

const RESTRICTION = { modelsRestricted: true, allowedModels: true } as const;

@Injectable()
export class AccessService implements AccessPort {
  constructor(private readonly prisma: PrismaService) {}

  /** Intersection of workspace, member and API key restrictions. A missing row permits nothing. */
  async getModelAccess(principal: Principal): Promise<ModelAccess> {
    const { workspaceId } = principal;
    const { userId, apiKeyId } = principalActor(principal);
    const db = this.prisma.client;
    const rows = await Promise.all([
      db.workspace.findUnique({ where: { id: workspaceId }, select: RESTRICTION }),
      ...(userId
        ? [db.membership.findUnique({ where: { workspaceId_userId: { workspaceId, userId } }, select: RESTRICTION })]
        : []),
      ...(apiKeyId ? [db.apiKey.findFirst({ where: { id: apiKeyId, workspaceId }, select: RESTRICTION })] : []),
    ]);
    return { allowedModels: intersectAllowedModels(rows.map((row) => (row ? toAllowedModels(row) : []))) };
  }
}
