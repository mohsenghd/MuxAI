import { Injectable } from '@nestjs/common';
import type { AdminAuditQuery, ApiPage, AuditEntryDto, AuditQuery } from '@muxai/contracts';
import type { AuditLogEntry, Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

/** Metadata of other domains may hold internal figures, so customers see it for these only. */
const WORKSPACE_VISIBLE_METADATA = /^(auth|member|invitation|apikey|workspace)\./;

function filters(query: AuditQuery): Prisma.AuditLogEntryWhereInput {
  return {
    ...(query.action ? { action: query.action.endsWith('.') ? { startsWith: query.action } : query.action } : {}),
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.from || query.to
      ? {
          occurredAt: {
            ...(query.from ? { gte: new Date(query.from) } : {}),
            ...(query.to ? { lte: new Date(query.to) } : {}),
          },
        }
      : {}),
  };
}

@Injectable()
export class AuditQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async listForWorkspace(workspaceId: string, query: AuditQuery): Promise<ApiPage<AuditEntryDto>> {
    const rows = await this.fetch({ workspaceId }, query);
    const userIds = actorIds(rows, 'USER');
    const insiders = await this.insiders(workspaceId, userIds);
    // Filtering by an outsider's ID must not confirm that they acted here.
    if (query.actorId && userIds.some((id) => !insiders.has(id))) return { data: [], nextCursor: null };
    const names = await this.names(rows, [...insiders], { workspaceId });

    return toPage(rows, query.limit, (r) => r.occurredAt, (row): AuditEntryDto => {
      const outsider = row.actorType === 'USER' && !insiders.has(row.actorId ?? '');
      return {
        ...base(row),
        actor: outsider ? { type: 'PLATFORM', id: null, name: null } : actor(row, names),
        metadata: WORKSPACE_VISIBLE_METADATA.test(row.action) ? toRecord(row.metadata) : null,
        ip: outsider ? null : row.ip,
      };
    });
  }

  /** Operator only. */
  async listAll(query: AdminAuditQuery): Promise<ApiPage<AuditEntryDto>> {
    const rows = await this.fetch(query.workspaceId ? { workspaceId: query.workspaceId } : {}, query);
    const names = await this.names(rows, actorIds(rows, 'USER'), {});
    return toPage(rows, query.limit, (r) => r.occurredAt, (row) => ({
      ...base(row),
      actor: actor(row, names),
      metadata: toRecord(row.metadata),
      ip: row.ip,
    }));
  }

  /**
   * Current members and people removed from the workspace. Any other actor is platform staff or
   * the reseller, whose identity is not the customer's business.
   */
  private async insiders(workspaceId: string, userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const [members, removed] = await Promise.all([
      this.prisma.client.membership.findMany({
        where: { workspaceId, userId: { in: userIds } },
        select: { userId: true },
      }),
      this.prisma.client.auditLogEntry.findMany({
        where: { workspaceId, action: 'member.removed', targetId: { in: userIds } },
        select: { targetId: true },
      }),
    ]);
    return new Set([...members.map((m) => m.userId), ...removed.flatMap((r) => (r.targetId ? [r.targetId] : []))]);
  }

  private fetch(scope: Prisma.AuditLogEntryWhereInput, query: AuditQuery): Promise<AuditLogEntry[]> {
    return this.prisma.client.auditLogEntry.findMany({
      where: { AND: [scope, filters(query), afterCursor('occurredAt', query.cursor)] },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
  }

  /** Display names of users and API keys by ID (IDs are unique across both). */
  private async names(
    rows: AuditLogEntry[],
    userIds: string[],
    keyScope: { workspaceId?: string },
  ): Promise<Map<string, string>> {
    const [users, keys] = await Promise.all([
      this.prisma.client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }),
      this.prisma.client.apiKey.findMany({
        where: { ...keyScope, id: { in: actorIds(rows, 'API_KEY') } },
        select: { id: true, name: true },
      }),
    ]);
    return new Map([...users, ...keys].map((r) => [r.id, r.name]));
  }
}

function actorIds(rows: AuditLogEntry[], type: AuditLogEntry['actorType']): string[] {
  return [...new Set(rows.flatMap((r) => (r.actorType === type && r.actorId ? [r.actorId] : [])))];
}

function actor(row: AuditLogEntry, names: Map<string, string>): AuditEntryDto['actor'] {
  return { type: row.actorType, id: row.actorId, name: row.actorId ? (names.get(row.actorId) ?? null) : null };
}

function base(row: AuditLogEntry) {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    workspaceId: row.workspaceId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
  };
}

function toRecord(value: Prisma.JsonValue): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
