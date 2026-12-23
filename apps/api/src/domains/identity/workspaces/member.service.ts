import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  EVENT_BUS,
  type Clock,
  type EventBus,
  type MemberDto,
  type SessionPrincipal,
  type UpdateMemberRequest,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditService } from '../audit/audit.service.ts';
import { SessionService } from '../auth/session.service.ts';
import { lockWorkspace } from '../database.ts';
import { fromAllowedModels, toAllowedModels } from '../model-access.ts';

const WITH_USER = { user: { select: { email: true, name: true } } } satisfies Prisma.MembershipInclude;
type MemberRow = Prisma.MembershipGetPayload<{ include: typeof WITH_USER }>;

function toDto(row: MemberRow): MemberDto {
  return {
    userId: row.userId,
    email: row.user.email,
    name: row.user.name,
    role: row.role,
    status: row.status,
    allowedModels: toAllowedModels(row),
    joinedAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class MemberService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sessions: SessionService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  async list(workspaceId: string): Promise<MemberDto[]> {
    const rows = await this.prisma.client.membership.findMany({
      where: { workspaceId },
      include: WITH_USER,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toDto);
  }

  async update(
    workspaceId: string,
    principal: SessionPrincipal,
    userId: string,
    input: UpdateMemberRequest,
  ): Promise<MemberDto> {
    const row = await this.mutate(workspaceId, userId, async (tx, current) => {
      const updated = await tx.membership.update({
        where: { id: current.id },
        data: {
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.allowedModels === undefined ? {} : fromAllowedModels(input.allowedModels)),
        },
        include: WITH_USER,
      });
      await this.record(tx, principal, workspaceId, userId, 'member.updated', {
        ...(input.role === undefined ? {} : { fromRole: current.role, toRole: input.role }),
        ...(input.allowedModels === undefined ? {} : { allowedModels: input.allowedModels }),
      });
      return updated;
    });
    return toDto(row);
  }

  async setStatus(
    workspaceId: string,
    principal: SessionPrincipal,
    userId: string,
    status: 'ACTIVE' | 'SUSPENDED',
  ): Promise<MemberDto> {
    const { row, changed } = await this.mutate(workspaceId, userId, async (tx, current) => {
      if (current.status === status) return { row: current, changed: false };
      const updated = await tx.membership.update({ where: { id: current.id }, data: { status }, include: WITH_USER });
      if (status === 'SUSPENDED') await this.sessions.detachFromWorkspace(tx, userId, workspaceId);
      const action = status === 'SUSPENDED' ? 'member.suspended' : 'member.reactivated';
      await this.record(tx, principal, workspaceId, userId, action);
      return { row: updated, changed: true };
    });
    if (changed && status === 'SUSPENDED') this.events.publish({ type: 'member.suspended', workspaceId, userId });
    return toDto(row);
  }

  /** Deletes the membership and revokes the member's own API keys, so rejoining does not revive them. */
  async remove(workspaceId: string, principal: SessionPrincipal, userId: string): Promise<void> {
    const revokedKeys = await this.mutate(workspaceId, userId, async (tx, current) => {
      await tx.membership.delete({ where: { id: current.id } });
      await this.sessions.detachFromWorkspace(tx, userId, workspaceId);
      const keys = await tx.apiKey.updateManyAndReturn({
        where: { workspaceId, ownerUserId: userId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: this.clock.now() },
        select: { id: true },
      });
      const revokedApiKeyIds = keys.map((k) => k.id);
      await this.record(tx, principal, workspaceId, userId, 'member.removed', {
        email: current.user.email,
        revokedApiKeyIds,
      });
      return revokedApiKeyIds;
    });
    this.events.publish({ type: 'member.removed', workspaceId, userId });
    for (const apiKeyId of revokedKeys) this.events.publish({ type: 'apikey.revoked', workspaceId, apiKeyId });
  }

  /**
   * Run a change to one member under the workspace row lock, then require that an effective admin
   * is left. Two admins demoting each other are serialized, so the second one fails.
   */
  private mutate<T>(
    workspaceId: string,
    userId: string,
    change: (tx: Prisma.TransactionClient, current: MemberRow) => Promise<T>,
  ): Promise<T> {
    return this.prisma.client.$transaction(async (tx) => {
      await lockWorkspace(tx, workspaceId);
      const current = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId } },
        include: WITH_USER,
      });
      if (!current) throw AppError.notFound('Member not found');
      const result = await change(tx, current);
      const admins = await tx.membership.count({
        where: { workspaceId, role: 'ADMIN', status: 'ACTIVE', user: { status: 'ACTIVE' } },
      });
      if (admins === 0) throw AppError.conflict('LAST_ADMIN', 'The workspace needs at least one active admin');
      return result;
    });
  }

  private record(
    tx: Prisma.TransactionClient,
    principal: SessionPrincipal,
    workspaceId: string,
    userId: string,
    action: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    return this.audit.recordIn(tx, { principal, workspaceId, action, targetType: 'user', targetId: userId, metadata });
  }
}
