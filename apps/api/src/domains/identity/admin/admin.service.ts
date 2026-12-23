// Operator customer administration. Reads across workspaces, so it is reachable solely through
// @RequireOperator() controllers.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  EVENT_BUS,
  type AdminCreatedWorkspace,
  type AdminCreateWorkspaceRequest,
  type AdminUserDto,
  type AdminUsersQuery,
  type AdminWorkspaceDetailDto,
  type AdminWorkspaceDto,
  type AdminWorkspacesQuery,
  type ApiPage,
  type Clock,
  type CreatedInvitation,
  type EventBus,
  type MailDelivery,
  type SessionPrincipal,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditService } from '../audit/audit.service.ts';
import { lockWorkspace } from '../database.ts';
import { assertNotDeleted } from '../deletion/deletion.service.ts';
import { InvitationService } from '../invitations/invitation.service.ts';
import { SecondFactorService } from '../auth/second-factor.service.ts';
import { MailQueue } from '../mail/mail-queue.ts';
import { MemberService } from '../workspaces/member.service.ts';
import { ResellerLinks } from '../workspaces/reseller-links.ts';
import { ResellerService } from '../workspaces/reseller.service.ts';

const WORKSPACE_INCLUDE = {
  reseller: { select: { id: true, name: true } },
  _count: { select: { memberships: true } },
} satisfies Prisma.WorkspaceInclude;
type WorkspaceRow = Prisma.WorkspaceGetPayload<{ include: typeof WORKSPACE_INCLUDE }>;

const USER_INCLUDE = {
  memberships: { include: { workspace: { select: { name: true } } }, orderBy: { createdAt: 'asc' } },
  secondFactor: { select: { confirmedAt: true } },
} satisfies Prisma.UserInclude;
type UserRow = Prisma.UserGetPayload<{ include: typeof USER_INCLUDE }>;

function toWorkspaceDto(row: WorkspaceRow): AdminWorkspaceDto {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    status: row.status,
    isReseller: row.isReseller,
    reseller: row.reseller,
    memberCount: row._count.memberships,
    createdAt: row.createdAt.toISOString(),
  };
}

/** How long the result of an operator's reset mail stays visible in the list. */
const RESET_MAIL_VISIBLE_MS = 7 * 24 * 3_600_000;

function toUserDto(row: UserRow, resetMail: MailDelivery | null = null): AdminUserDto {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    status: row.status,
    isPlatformOperator: row.isPlatformOperator,
    secondFactorEnabled: Boolean(row.secondFactor?.confirmedAt),
    createdAt: row.createdAt.toISOString(),
    memberships: row.memberships.map((m) => ({
      workspaceId: m.workspaceId,
      workspaceName: m.workspace.name,
      role: m.role,
      status: m.status,
    })),
    resetMail,
  };
}

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secondFactor: SecondFactorService,
    private readonly audit: AuditService,
    private readonly invitations: InvitationService,
    private readonly members: MemberService,
    private readonly links: ResellerLinks,
    private readonly resellers: ResellerService,
    private readonly mails: MailQueue,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async listWorkspaces(query: AdminWorkspacesQuery): Promise<ApiPage<AdminWorkspaceDto>> {
    const rows = await this.prisma.client.workspace.findMany({
      where: {
        AND: [
          query.search ? { OR: [{ name: { contains: query.search, mode: 'insensitive' } }, { id: query.search }] } : {},
          query.status ? { status: query.status } : {},
          query.reseller ? { isReseller: query.reseller === 'true' } : {},
          afterCursor('createdAt', query.cursor),
        ],
      },
      include: WORKSPACE_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (r) => r.createdAt, toWorkspaceDto);
  }

  async getWorkspace(id: string): Promise<AdminWorkspaceDetailDto> {
    const workspace = await this.findWorkspace(id);
    const [members, customers, openInvitations] = await Promise.all([
      this.members.list(id),
      this.resellers.listCustomers(id),
      this.invitations.listOpen(id),
    ]);
    return { ...workspace, members, customers, openInvitations };
  }

  async createWorkspace(
    principal: SessionPrincipal,
    input: AdminCreateWorkspaceRequest,
  ): Promise<AdminCreatedWorkspace> {
    const { id, adminInvitation } = await this.prisma.client.$transaction(async (tx) => {
      const workspace = await tx.workspace.create({ data: { name: input.name, isReseller: input.isReseller } });
      if (input.resellerWorkspaceId) await this.links.link(tx, input.resellerWorkspaceId, workspace.id);
      await this.record(tx, principal, workspace.id, 'workspace.created', {
        name: input.name,
        isReseller: input.isReseller,
        resellerWorkspaceId: input.resellerWorkspaceId,
      });
      const invitation = await this.invitations.createIn(tx, workspace.id, principal, {
        email: input.adminEmail,
        role: 'ADMIN',
      });
      return { id: workspace.id, adminInvitation: invitation };
    });
    this.events.publish({ type: 'workspace.created', workspaceId: id });
    return { workspace: await this.findWorkspace(id), adminInvitation };
  }

  /** Suspension blocks every session context and API key through the resolver; nothing is revoked. */
  async setWorkspaceStatus(
    principal: SessionPrincipal,
    id: string,
    status: 'ACTIVE' | 'SUSPENDED',
  ): Promise<AdminWorkspaceDto> {
    const changed = await this.prisma.client.$transaction(async (tx) => {
      const workspace = await lockWorkspace(tx, id);
      await assertNotDeleted(tx, id);
      if (workspace.status === status) return false;
      await tx.workspace.update({ where: { id }, data: { status } });
      await this.record(tx, principal, id, status === 'SUSPENDED' ? 'workspace.suspended' : 'workspace.reactivated');
      return true;
    });
    if (changed && status === 'SUSPENDED') this.events.publish({ type: 'workspace.suspended', workspaceId: id });
    return this.findWorkspace(id);
  }

  async setReseller(principal: SessionPrincipal, id: string, enabled: boolean): Promise<AdminWorkspaceDto> {
    await this.prisma.client.$transaction(async (tx) => {
      if (await this.links.setReseller(tx, id, enabled)) {
        await this.record(tx, principal, id, enabled ? 'workspace.reseller_granted' : 'workspace.reseller_revoked');
      }
    });
    return this.findWorkspace(id);
  }

  async linkReseller(principal: SessionPrincipal, customerId: string, resellerId: string): Promise<AdminWorkspaceDto> {
    await this.prisma.client.$transaction(async (tx) => {
      if (await this.links.link(tx, resellerId, customerId)) {
        await this.record(tx, principal, customerId, 'workspace.reseller_linked', { resellerWorkspaceId: resellerId });
      }
    });
    return this.findWorkspace(customerId);
  }

  async unlinkReseller(principal: SessionPrincipal, customerId: string): Promise<AdminWorkspaceDto> {
    await this.prisma.client.$transaction(async (tx) => {
      const former = await this.links.unlink(tx, customerId);
      if (former) {
        await this.record(tx, principal, customerId, 'workspace.reseller_unlinked', { resellerWorkspaceId: former });
      }
    });
    return this.findWorkspace(customerId);
  }

  async inviteAdmin(principal: SessionPrincipal, workspaceId: string, email: string): Promise<CreatedInvitation> {
    return this.prisma.client.$transaction(async (tx) => {
      await lockWorkspace(tx, workspaceId);
      await assertNotDeleted(tx, workspaceId);
      return this.invitations.replaceAdminInvitation(tx, workspaceId, principal, email, 'same_email');
    });
  }

  async listUsers(query: AdminUsersQuery): Promise<ApiPage<AdminUserDto>> {
    const rows = await this.prisma.client.user.findMany({
      where: {
        AND: [
          query.search
            ? {
                OR: [
                  { email: { contains: query.search.toLowerCase() } },
                  { name: { contains: query.search, mode: 'insensitive' } },
                  { id: query.search },
                ],
              }
            : {},
          query.operator ? { isPlatformOperator: query.operator === 'true' } : {},
          afterCursor('createdAt', query.cursor),
        ],
      },
      include: USER_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const mails = await this.resetMailsOf(rows);
    return toPage(rows, query.limit, (r) => r.createdAt, (row) => toUserDto(row, mails.get(row.id)));
  }

  async setOperator(principal: SessionPrincipal, userId: string, enabled: boolean): Promise<AdminUserDto> {
    await this.prisma.client.$transaction(async (tx) => {
      // Lock every active operator, so two operators removing each other are serialized.
      const operators = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE is_platform_operator AND status = 'ACTIVE' ORDER BY id FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: userId }, select: { isPlatformOperator: true, status: true } });
      if (!user) throw AppError.notFound('User not found');
      if (user.isPlatformOperator === enabled) return;
      if (enabled && user.status !== 'ACTIVE') throw AppError.conflict('USER_NOT_ACTIVE', 'The user is not active');
      if (!enabled && !operators.some((o) => o.id !== userId)) {
        throw AppError.conflict('LAST_OPERATOR', 'The platform needs at least one active operator');
      }
      await tx.user.update({ where: { id: userId }, data: { isPlatformOperator: enabled } });
      await this.audit.recordIn(tx, {
        principal,
        workspaceId: null,
        action: enabled ? 'operator.granted' : 'operator.revoked',
        targetType: 'user',
        targetId: userId,
      });
    });
    const row = await this.prisma.client.user.findUniqueOrThrow({ where: { id: userId }, include: USER_INCLUDE });
    return toUserDto(row, (await this.resetMailsOf([row])).get(userId));
  }

  async resetSecondFactor(principal: SessionPrincipal, userId: string): Promise<AdminUserDto> {
    await this.secondFactor.resetByOperator(principal, userId);
    const row = await this.prisma.client.user.findUniqueOrThrow({ where: { id: userId }, include: USER_INCLUDE });
    return toUserDto(row, (await this.resetMailsOf([row])).get(userId));
  }

  private resetMailsOf(rows: UserRow[]): Promise<Map<string, MailDelivery>> {
    const since = new Date(this.clock.now().getTime() - RESET_MAIL_VISIBLE_MS);
    return this.mails.deliveries('PASSWORD_RESET', rows.map((row) => row.id), since);
  }

  private async findWorkspace(id: string): Promise<AdminWorkspaceDto> {
    const row = await this.prisma.client.workspace.findUnique({ where: { id }, include: WORKSPACE_INCLUDE });
    if (!row) throw AppError.notFound('Workspace not found');
    return toWorkspaceDto(row);
  }

  private record(
    tx: Prisma.TransactionClient,
    principal: SessionPrincipal,
    workspaceId: string,
    action: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    return this.audit.recordIn(tx, {
      principal,
      workspaceId,
      action,
      targetType: 'workspace',
      targetId: workspaceId,
      metadata,
    });
  }
}
