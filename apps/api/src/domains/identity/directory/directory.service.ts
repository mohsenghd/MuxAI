import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '@muxai/contracts';
import type { DirectoryPort, MemberSummary, NanoUsd, UserSummary, WorkspaceSummary } from '@muxai/contracts';
import type { Workspace } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';

function toWorkspaceSummary(row: Workspace): WorkspaceSummary {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    status: row.status,
    isReseller: row.isReseller,
    resellerWorkspaceId: row.resellerWorkspaceId,
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class DirectoryService implements DirectoryPort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async getWorkspace(workspaceId: string): Promise<WorkspaceSummary | null> {
    const row = await this.prisma.client.workspace.findUnique({ where: { id: workspaceId } });
    return row ? toWorkspaceSummary(row) : null;
  }

  async getWorkspaces(workspaceIds: string[]): Promise<WorkspaceSummary[]> {
    if (workspaceIds.length === 0) return [];
    const rows = await this.prisma.client.workspace.findMany({ where: { id: { in: workspaceIds } } });
    return rows.map(toWorkspaceSummary);
  }

  /** Operator-scoped callers only. */
  async listAllWorkspaces(): Promise<WorkspaceSummary[]> {
    const rows = await this.prisma.client.workspace.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return rows.map(toWorkspaceSummary);
  }

  async listResellerCustomers(resellerWorkspaceId: string): Promise<WorkspaceSummary[]> {
    const rows = await this.prisma.client.workspace.findMany({
      where: { resellerWorkspaceId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toWorkspaceSummary);
  }

  async getUsers(userIds: string[]): Promise<UserSummary[]> {
    if (userIds.length === 0) return [];
    return this.prisma.client.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, email: true, name: true },
    });
  }

  async listMembers(workspaceId: string): Promise<MemberSummary[]> {
    const rows = await this.prisma.client.membership.findMany({
      where: { workspaceId },
      select: { role: true, status: true, user: { select: { id: true, email: true, name: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(({ user, role, status }) => ({ ...user, role, status }));
  }

  async isActiveMember(workspaceId: string, userId: string): Promise<boolean> {
    const count = await this.prisma.client.membership.count({
      where: { workspaceId, userId, status: 'ACTIVE', user: { status: 'ACTIVE' } },
    });
    return count > 0;
  }

  async getApiKeyNames(workspaceId: string, apiKeyIds: string[]): Promise<Map<string, string>> {
    if (apiKeyIds.length === 0) return new Map();
    const rows = await this.prisma.client.apiKey.findMany({
      where: { workspaceId, id: { in: apiKeyIds } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /** Status and expiry of the key only; suspended workspaces and owners are not considered. */
  async isApiKeyActive(workspaceId: string, apiKeyId: string): Promise<boolean> {
    const count = await this.prisma.client.apiKey.count({
      where: {
        workspaceId,
        id: apiKeyId,
        status: 'ACTIVE',
        // Same boundary as request authentication: at `expiresAt` the key is expired.
        OR: [{ expiresAt: null }, { expiresAt: { gt: this.clock.now() } }],
      },
    });
    return count > 0;
  }

  /** Throws for an unknown key: "no such key" must never read as "no cap". */
  async getApiKeySpendingLimit(workspaceId: string, apiKeyId: string): Promise<NanoUsd | null> {
    const row = await this.prisma.client.apiKey.findFirst({
      where: { workspaceId, id: apiKeyId },
      select: { spendingLimitNano: true },
    });
    if (!row) throw new Error('getApiKeySpendingLimit: API key not found in workspace');
    return row.spendingLimitNano;
  }
}
