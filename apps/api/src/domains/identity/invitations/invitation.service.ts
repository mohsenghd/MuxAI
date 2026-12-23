import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  type AcceptInvitationRequest,
  type ApiPage,
  type Clock,
  type CreatedInvitation,
  type InvitationDto,
  type InvitationPreview,
  type MailDelivery,
  type MeResponse,
  type PageQuery,
  type SessionPrincipal,
  type WorkspaceRole,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { sha256Hex } from '../../../common/security/crypto.ts';
import { AuditService } from '../audit/audit.service.ts';
import { AttemptLimiter } from '../auth/attempt-limiter.ts';
import { AuthService } from '../auth/auth.service.ts';
import type { ClientInfo } from '../auth/client-info.ts';
import { OneTimeLinks } from '../auth/one-time-links.ts';
import { PasswordService } from '../auth/password.service.ts';
import { isUniqueViolation, lockWorkspace } from '../database.ts';
import { MailQueue } from '../mail/mail-queue.ts';

export const INVITATION_TTL_MS = 7 * 24 * 3_600_000;

const WITH_INVITER = { invitedBy: { select: { name: true } } } satisfies Prisma.InvitationInclude;
type InvitationRow = Prisma.InvitationGetPayload<{ include: typeof WITH_INVITER }>;

/** `nonce` exists only when the link is sent by mail. */
type NewToken = { token: string; tokenHash: string; nonce?: string };

const OPEN = { acceptedAt: null, revokedAt: null } as const;

const invalidInvitation = () =>
  AppError.badRequest('INVALID_INVITATION', 'The invitation link is invalid, expired or already used');
const alreadyMember = () => AppError.conflict('ALREADY_MEMBER', 'This person is already a member of the workspace');

@Injectable()
export class InvitationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly links: OneTimeLinks,
    private readonly mails: MailQueue,
    private readonly audit: AuditService,
    private readonly limiter: AttemptLimiter,
    private readonly passwords: PasswordService,
    private readonly auth: AuthService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(workspaceId: string, query: PageQuery): Promise<ApiPage<InvitationDto>> {
    const rows = await this.prisma.client.invitation.findMany({
      where: { workspaceId, ...afterCursor('createdAt', query.cursor) },
      include: WITH_INVITER,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const mails = await this.mailsOf(rows);
    return toPage(rows, query.limit, (r) => r.createdAt, (row) => this.toDto(row, mails.get(row.id)));
  }

  async listOpen(workspaceId: string): Promise<InvitationDto[]> {
    const rows = await this.prisma.client.invitation.findMany({
      where: { workspaceId, ...OPEN, expiresAt: { gt: this.clock.now() } },
      include: WITH_INVITER,
      orderBy: { createdAt: 'desc' },
    });
    const mails = await this.mailsOf(rows);
    return rows.map((row) => this.toDto(row, mails.get(row.id)));
  }

  /**
   * For a reseller: how the first-admin mail of each customer went. Only customers without any
   * member are looked at; afterwards invitations are the customer's own business.
   */
  async adminMailOfEmptyCustomers(resellerWorkspaceId: string): Promise<Map<string, MailDelivery>> {
    const result = new Map<string, MailDelivery>();
    if (!this.mails.enabled) return result;
    const rows = await this.prisma.client.invitation.findMany({
      where: { ...OPEN, workspace: { resellerWorkspaceId, memberships: { none: {} } } },
      include: WITH_INVITER,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const mails = await this.mailsOf(rows);
    for (const row of rows) {
      const mail = mails.get(row.id);
      if (mail) result.set(row.workspaceId, mail);
    }
    return result;
  }

  async create(
    workspaceId: string,
    principal: SessionPrincipal,
    input: { email: string; role: WorkspaceRole },
  ): Promise<CreatedInvitation> {
    try {
      return await this.prisma.client.$transaction((tx) => this.createIn(tx, workspaceId, principal, input));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw AppError.conflict('INVITATION_OPEN', 'An open invitation for this email already exists');
      }
      throw error;
    }
  }

  /** Also used when a workspace is created together with its first admin's invitation. */
  async createIn(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    principal: SessionPrincipal,
    { email, role }: { email: string; role: WorkspaceRole },
  ): Promise<CreatedInvitation> {
    await this.assertNotMember(tx, workspaceId, email);
    const now = this.clock.now();
    // An expired invitation still occupies the "one open per email" index; close it.
    await tx.invitation.updateMany({
      where: { workspaceId, email, ...OPEN, expiresAt: { lte: now } },
      data: { revokedAt: now },
    });
    const link = this.newToken();
    const row = await tx.invitation.create({
      data: {
        workspaceId,
        email,
        role,
        tokenHash: link.tokenHash,
        invitedByUserId: principal.userId,
        createdAt: now,
        expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
      },
      include: WITH_INVITER,
    });
    return this.deliver(tx, principal, row, link, 'invitation.created');
  }

  /**
   * First-admin invitation from outside the workspace (operator, reseller), replacing earlier ones
   * because a lost link cannot be shown again. The caller holds the workspace lock.
   * `scope: 'all'` also closes links created for other addresses.
   */
  async replaceAdminInvitation(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    principal: SessionPrincipal,
    email: string,
    scope: 'same_email' | 'all',
  ): Promise<CreatedInvitation> {
    await tx.invitation.updateMany({
      where: { workspaceId, ...OPEN, ...(scope === 'same_email' ? { email } : {}) },
      data: { revokedAt: this.clock.now() },
    });
    return this.createIn(tx, workspaceId, principal, { email, role: 'ADMIN' });
  }

  async resend(workspaceId: string, principal: SessionPrincipal, id: string): Promise<CreatedInvitation> {
    return this.prisma.client.$transaction(async (tx) => {
      const link = this.newToken();
      const { count } = await tx.invitation.updateMany({
        where: { id, workspaceId, ...OPEN },
        data: { tokenHash: link.tokenHash, expiresAt: new Date(this.clock.now().getTime() + INVITATION_TTL_MS) },
      });
      const row = await this.findIn(tx, workspaceId, id);
      if (count === 0) throw AppError.conflict('INVITATION_CLOSED', 'The invitation was already accepted or revoked');
      await this.assertNotMember(tx, workspaceId, row.email);
      return this.deliver(tx, principal, row, link, 'invitation.resent');
    });
  }

  /** Idempotent for revoked invitations; an accepted one can no longer be revoked. */
  async revoke(workspaceId: string, principal: SessionPrincipal, id: string): Promise<InvitationDto> {
    const revoked = await this.prisma.client.$transaction(async (tx) => {
      const { count } = await tx.invitation.updateMany({
        where: { id, workspaceId, ...OPEN },
        data: { revokedAt: this.clock.now() },
      });
      const row = await this.findIn(tx, workspaceId, id);
      if (row.acceptedAt) throw AppError.conflict('INVITATION_CLOSED', 'The invitation was already accepted');
      if (count > 0) await this.record(tx, principal, row, 'invitation.revoked');
      return row;
    });
    return this.toDto(revoked, (await this.mailsOf([revoked])).get(id));
  }

  async preview(token: string, client: ClientInfo): Promise<InvitationPreview> {
    await this.limiter.consume('invitation', client.ip, token);
    const row = await this.findUsable(this.prisma.client, token);
    const accounts = await this.prisma.client.user.count({ where: { email: row.email } });
    return {
      workspaceName: row.workspace.name,
      email: row.email,
      role: row.role,
      expiresAt: row.expiresAt.toISOString(),
      accountExists: accounts > 0,
    };
  }

  /** New account: the token proves the invitation, the visitor chooses name and password. */
  async acceptAsNewUser(
    input: AcceptInvitationRequest,
    client: ClientInfo,
  ): Promise<{ token: string; me: MeResponse }> {
    await this.limiter.consume('invitation', client.ip, input.token);
    await this.findUsable(this.prisma.client, input.token);
    const passwordHash = await this.passwords.hash(input.password);
    const accountExists = () => AppError.conflict('ACCOUNT_EXISTS', 'An account with this email already exists');
    let joined: { userId: string; workspaceId: string };
    try {
      joined = await this.prisma.client.$transaction(async (tx) => {
        const row = await this.findUsable(tx, input.token);
        if ((await tx.user.count({ where: { email: row.email } })) > 0) throw accountExists();
        const user = await tx.user.create({
          data: { email: row.email, name: input.name, passwordHash, locale: input.locale ?? 'fa' },
        });
        await this.join(tx, row, user.id);
        return { userId: user.id, workspaceId: row.workspaceId };
      });
    } catch (error) {
      // Two accept requests for the same email at once.
      if (isUniqueViolation(error)) throw accountExists();
      throw error;
    }
    return this.auth.openSession(joined.userId, client, joined.workspaceId);
  }

  /** Existing account: the signed-in user must be the person who was invited. */
  async acceptAsUser(token: string, principal: SessionPrincipal, client: ClientInfo): Promise<MeResponse> {
    await this.limiter.consume('invitation', client.ip, token);
    try {
      await this.prisma.client.$transaction(async (tx) => {
        const row = await this.findUsable(tx, token);
        const user = await tx.user.findUniqueOrThrow({ where: { id: principal.userId }, select: { email: true } });
        if (user.email !== row.email) {
          throw new AppError(403, 'INVITATION_EMAIL_MISMATCH', 'The invitation is for a different email address');
        }
        await this.join(tx, row, principal.userId);
        await tx.session.updateMany({
          where: { id: principal.sessionId, revokedAt: null },
          data: { activeWorkspaceId: row.workspaceId },
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyMember();
      throw error;
    }
    return this.auth.me(principal);
  }

  /** Consume the invitation and create the membership; exactly one caller can win the update. */
  private async join(
    tx: Prisma.TransactionClient,
    row: { id: string; workspaceId: string; role: WorkspaceRole },
    userId: string,
  ): Promise<void> {
    const workspace = await lockWorkspace(tx, row.workspaceId);
    if (workspace.status !== 'ACTIVE') throw invalidInvitation();
    // Same lock order as the deletion of a user, which must not leave a membership behind.
    const active = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM users WHERE id = ${userId} AND status = 'ACTIVE' FOR SHARE`;
    if (active.length === 0) throw AppError.unauthenticated();
    const now = this.clock.now();
    const { count } = await tx.invitation.updateMany({
      where: { id: row.id, ...OPEN, expiresAt: { gt: now } },
      data: { acceptedAt: now, acceptedByUserId: userId },
    });
    if (count !== 1) throw invalidInvitation();
    await tx.membership.create({ data: { workspaceId: row.workspaceId, userId, role: row.role, createdAt: now } });
    await this.audit.recordIn(
      tx,
      {
        principal: null,
        workspaceId: row.workspaceId,
        action: 'invitation.accepted',
        targetType: 'invitation',
        targetId: row.id,
        metadata: { role: row.role },
      },
      { actorType: 'USER', actorId: userId },
    );
  }

  private async assertNotMember(tx: Prisma.TransactionClient, workspaceId: string, email: string): Promise<void> {
    if ((await tx.membership.count({ where: { workspaceId, user: { email } } })) > 0) throw alreadyMember();
  }

  private async findUsable(tx: Prisma.TransactionClient, token: string) {
    const row = await tx.invitation.findFirst({
      where: {
        tokenHash: sha256Hex(token),
        ...OPEN,
        expiresAt: { gt: this.clock.now() },
        workspace: { status: 'ACTIVE' },
      },
      include: { workspace: { select: { name: true } } },
    });
    if (!row) throw invalidInvitation();
    return row;
  }

  private async findIn(tx: Prisma.TransactionClient, workspaceId: string, id: string): Promise<InvitationRow> {
    const row = await tx.invitation.findFirst({ where: { id, workspaceId }, include: WITH_INVITER });
    if (!row) throw AppError.notFound('Invitation not found');
    return row;
  }

  private newToken(): NewToken {
    return this.mails.enabled ? this.mails.newToken() : this.links.newToken();
  }

  private mailsOf(rows: InvitationRow[]): Promise<Map<string, MailDelivery>> {
    // The latest link of an invitation was issued one lifetime before it expires.
    const oldest = Math.min(...rows.map((row) => row.expiresAt.getTime())) - INVITATION_TTL_MS;
    return this.mails.deliveries('INVITATION', rows.map((row) => row.id), new Date(rows.length > 0 ? oldest : 0));
  }

  /**
   * With a mail service the link goes to the invited address only: returning it as well would let
   * the inviter accept in the name of that address. Without one, the inviter passes it on.
   */
  private async deliver(
    tx: Prisma.TransactionClient,
    principal: SessionPrincipal,
    row: InvitationRow,
    { token, nonce }: NewToken,
    action: string,
  ): Promise<CreatedInvitation> {
    const inviter = await tx.user.findUniqueOrThrow({ where: { id: principal.userId }, select: { locale: true } });
    if (nonce !== undefined) {
      await this.mails.limitInvitation(principal.userId, principal.workspaceId, row.email);
      const recipient = await tx.user.findUnique({ where: { email: row.email }, select: { locale: true } });
      const locale = recipient?.locale ?? inviter.locale;
      const mailId = await this.mails.queue(row.workspaceId, { kind: 'INVITATION', nonce, locale });
      await this.record(tx, principal, row, action, { mailId });
      const mail: MailDelivery = { status: 'QUEUED', reason: null, at: this.clock.now().toISOString() };
      return { invitation: this.toDto(row, mail), inviteUrl: null };
    }
    const inviteUrl = this.links.url('invite', inviter.locale, token);
    await this.links.recordMail(tx, {
      kind: 'INVITATION',
      recipient: row.email,
      link: inviteUrl,
      // The context the inviter works in; for a reseller or operator not the invited workspace.
      workspaceId: principal.workspaceId || null,
      triggeredByUserId: principal.userId,
    });
    await this.record(tx, principal, row, action);
    return { invitation: this.toDto(row), inviteUrl };
  }

  private record(
    tx: Prisma.TransactionClient,
    principal: SessionPrincipal,
    row: InvitationRow,
    action: string,
    extra: Record<string, string> = {},
  ): Promise<void> {
    return this.audit.recordIn(tx, {
      principal,
      workspaceId: row.workspaceId,
      action,
      targetType: 'invitation',
      targetId: row.id,
      metadata: { email: row.email, role: row.role, ...extra },
    });
  }

  private statusOf(row: InvitationRow): InvitationDto['status'] {
    if (row.acceptedAt) return 'ACCEPTED';
    if (row.revokedAt) return 'REVOKED';
    return row.expiresAt <= this.clock.now() ? 'EXPIRED' : 'PENDING';
  }

  private toDto(row: InvitationRow, mail: MailDelivery | null = null): InvitationDto {
    return {
      id: row.id,
      email: row.email,
      role: row.role,
      status: this.statusOf(row),
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      invitedByName: row.invitedBy?.name ?? null,
      mail,
    };
  }
}
