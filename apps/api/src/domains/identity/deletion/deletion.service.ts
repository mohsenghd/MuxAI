// Data deletion. Rows that billing and the audit log refer to are kept: a deleted workspace is
// closed for good, a deleted user is anonymized. Other domains purge their own data on
// `workspace.deleted` and `user.deleted`; the purge job repeats both events for some days, because
// in-process delivery can be lost.
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AppError,
  BILLING_PORT,
  CLOCK,
  EVENT_BUS,
  STORAGE_PORT,
  formatNanoUsd,
  type ApiPage,
  type BillingPort,
  type Clock,
  type ConfirmWorkspaceDeletion,
  type DeletionRequestsQuery,
  type EventBus,
  type SessionPrincipal,
  type WorkspaceCredit,
  type WorkspaceDeletionDto,
} from '@muxai/contracts';
import type { DataDeletion, Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { randomToken } from '../../../common/security/crypto.ts';
import { LocalStorage } from '../../../common/storage/local-storage.ts';
import { AuditService } from '../audit/audit.service.ts';
import { AttemptLimiter } from '../auth/attempt-limiter.ts';
import type { ClientInfo } from '../auth/client-info.ts';
import { PasswordService } from '../auth/password.service.ts';
import { isUniqueViolation, lockWorkspace, lockWorkspaces } from '../database.ts';

export const DELETED_USER_NAME = 'Deleted user';
export const deletedUserEmail = (userId: string): string => `deleted-${userId}@deleted.invalid`;

/** Refuse to change a workspace that was deleted. Call under its row lock. */
export async function assertNotDeleted(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  const deleted = await tx.dataDeletion.count({
    where: { subject: 'WORKSPACE', subjectId: workspaceId, status: 'COMPLETED' },
  });
  if (deleted > 0) throw AppError.conflict('WORKSPACE_DELETED', 'The workspace was deleted');
}

const openRequest = (workspaceId: string) =>
  ({ subject: 'WORKSPACE', subjectId: workspaceId, status: 'REQUESTED' }) as const;

@Injectable()
export class DeletionService {
  private readonly logger = new Logger('DeletionService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly limiter: AttemptLimiter,
    private readonly passwords: PasswordService,
    @Inject(STORAGE_PORT) private readonly storage: LocalStorage,
    @Inject(BILLING_PORT) private readonly billing: BillingPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ---------- Workspace ----------

  async getOpenRequest(workspaceId: string): Promise<WorkspaceDeletionDto | null> {
    const row = await this.prisma.client.dataDeletion.findFirst({ where: openRequest(workspaceId) });
    return row ? this.toDto(row) : null;
  }

  async listRequests(query: DeletionRequestsQuery): Promise<ApiPage<WorkspaceDeletionDto>> {
    const rows = await this.prisma.client.dataDeletion.findMany({
      where: {
        subject: 'WORKSPACE',
        ...(query.status ? { status: query.status } : {}),
        ...afterCursor('requestedAt', query.cursor),
      },
      orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const page = toPage(rows, query.limit, (r) => r.requestedAt, (row) => row);
    return { data: await this.toDtos(page.data), nextCursor: page.nextCursor };
  }

  async requestWorkspaceDeletion(principal: SessionPrincipal, confirmName: string): Promise<WorkspaceDeletionDto> {
    const { workspaceId, userId } = principal;
    try {
      const row = await this.prisma.client.$transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, workspaceId);
        assertConfirmed(confirmName, workspace.name);
        const created = await tx.dataDeletion.create({
          data: { ...openRequest(workspaceId), requestedByUserId: userId, requestedAt: this.clock.now() },
        });
        await this.recordWorkspace(tx, principal, workspaceId, 'workspace.deletion_requested');
        return created;
      });
      return await this.toDto(row);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Already requested: same answer as the first time.
      const existing = await this.getOpenRequest(workspaceId);
      if (!existing) throw AppError.conflict('CONCURRENT_CHANGE', 'The request changed meanwhile, try again');
      return existing;
    }
  }

  async cancelWorkspaceDeletion(principal: SessionPrincipal): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      await this.closeRequest(tx, principal, principal.workspaceId, 'CANCELLED');
      await this.recordWorkspace(tx, principal, principal.workspaceId, 'workspace.deletion_cancelled');
    });
  }

  /** Operator only, and only on an admin's request. */
  async deleteWorkspace(
    principal: SessionPrincipal,
    workspaceId: string,
    { confirmName, acknowledgeCredit, expectedCredit }: ConfirmWorkspaceDeletion,
  ): Promise<WorkspaceDeletionDto> {
    const { wasActive, revokedKeys } = await this.prisma.client.$transaction(async (tx) => {
      const workspace = await lockWorkspace(tx, workspaceId);
      await assertNotDeleted(tx, workspaceId);
      await this.closeRequest(tx, principal, workspaceId, 'COMPLETED');
      assertConfirmed(confirmName, workspace.name);
      await this.assertNoCustomers(tx, workspaceId);
      // Closed under billing's wallet lock in this transaction: no credit can arrive between the
      // check and the deletion, and a refusal leaves the wallet open. What is left stays on record.
      const left = await this.billing.closeWallet(workspaceId, { transaction: tx });
      const credit = creditDto(left);
      if (
        expectedCredit &&
        (expectedCredit.available !== credit.available || expectedCredit.reserved !== credit.reserved)
      ) {
        throw AppError.conflict('CREDIT_CHANGED', 'The credit of the workspace changed meanwhile', credit);
      }
      if ((left.available > 0n || left.reserved > 0n) && !acknowledgeCredit) {
        throw AppError.conflict('CREDIT_REMAINING', 'The workspace still has credit, acknowledge it to continue', credit);
      }

      const keys = await this.revokeKeys(tx, { workspaceId });
      await tx.session.updateMany({ where: { activeWorkspaceId: workspaceId }, data: { activeWorkspaceId: null } });
      await tx.membership.deleteMany({ where: { workspaceId } });
      await tx.invitation.deleteMany({ where: { workspaceId } });
      await tx.notification.deleteMany({ where: { workspaceId } });
      await tx.devMail.deleteMany({ where: { workspaceId } });
      // The name stays: invoices and the ledger need the counterparty.
      await tx.workspace.update({ where: { id: workspaceId }, data: { status: 'SUSPENDED' } });
      await this.recordWorkspace(tx, principal, workspaceId, 'workspace.deleted', {
        revokedApiKeyIds: keys,
        credit,
        creditAcknowledged: acknowledgeCredit,
      });
      return { wasActive: workspace.status === 'ACTIVE', revokedKeys: keys };
    });
    if (wasActive) this.events.publish({ type: 'workspace.suspended', workspaceId });
    for (const apiKeyId of revokedKeys) this.events.publish({ type: 'apikey.revoked', workspaceId, apiKeyId });
    await this.purgeWorkspaceData(workspaceId);
    const row = await this.prisma.client.dataDeletion.findFirstOrThrow({
      where: { subject: 'WORKSPACE', subjectId: workspaceId, status: 'COMPLETED' },
    });
    return this.toDto(row);
  }

  // ---------- User ----------

  async deleteOwnAccount(principal: SessionPrincipal, password: string, client: ClientInfo): Promise<void> {
    await this.limiter.consume('password_change', client.ip, principal.userId);
    const user = await this.prisma.client.user.findUniqueOrThrow({ where: { id: principal.userId } });
    if (!(await this.passwords.verify(user.passwordHash, password))) {
      throw new AppError(403, 'WRONG_PASSWORD', 'The current password is incorrect');
    }
    await this.limiter.succeed('password_change', client.ip, principal.userId);
    await this.deleteUser(principal, principal.userId);
  }

  /** Operator only. */
  async deleteUserAsOperator(principal: SessionPrincipal, userId: string, confirmEmail: string): Promise<void> {
    const user = await this.prisma.client.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user) throw AppError.notFound('User not found');
    assertConfirmed(confirmEmail, user.email);
    await this.deleteUser(principal, userId);
  }

  private async deleteUser(principal: SessionPrincipal, userId: string): Promise<void> {
    // A valid hash of a password nobody knows: checking it costs the same as for any account.
    const unusableHash = await this.passwords.hash(randomToken());
    const { memberships, revokedKeys } = await this.prisma.client.$transaction(async (tx) => {
      // Workspaces first, then users: the order every membership change uses.
      const known = await tx.membership.findMany({ where: { userId }, select: { workspaceId: true } });
      if (known.length > 0) await lockWorkspaces(tx, known.map((m) => m.workspaceId));
      const locked = await tx.$queryRaw<{ id: string; email: string; status: string; is_platform_operator: boolean }[]>`
        SELECT id, email, status::text AS status, is_platform_operator FROM users
        WHERE id = ${userId} OR (is_platform_operator AND status = 'ACTIVE') ORDER BY id FOR UPDATE`;
      const user = locked.find((u) => u.id === userId);
      if (!user || user.email === deletedUserEmail(userId)) throw AppError.notFound('User not found');
      if (user.is_platform_operator && !locked.some((u) => u.id !== userId)) {
        throw AppError.conflict('LAST_OPERATOR', 'The platform needs at least one active operator');
      }
      const current = await tx.membership.findMany({ where: { userId }, include: { workspace: { select: { name: true } } } });
      if (current.some((m) => !known.some((k) => k.workspaceId === m.workspaceId))) {
        throw AppError.conflict('CONCURRENT_CHANGE', 'The memberships changed meanwhile, try again');
      }

      await tx.membership.deleteMany({ where: { userId } });
      await this.assertAdminsLeft(tx, current.filter((m) => m.role === 'ADMIN' && m.status === 'ACTIVE'));
      const keys = await tx.apiKey.updateManyAndReturn({
        where: { ownerUserId: userId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: this.clock.now() },
        select: { id: true, workspaceId: true },
      });
      await tx.session.deleteMany({ where: { userId } });
      await tx.passwordResetToken.deleteMany({ where: { userId } });
      await tx.secondFactor.deleteMany({ where: { userId } });
      await tx.recoveryCode.deleteMany({ where: { userId } });
      await tx.notification.deleteMany({ where: { userId } });
      await tx.invitation.deleteMany({ where: { OR: [{ email: user.email }, { acceptedByUserId: userId }] } });
      await tx.devMail.deleteMany({ where: { OR: [{ recipient: user.email }, { triggeredByUserId: userId }] } });
      await tx.accessRequest.deleteMany({ where: { email: user.email } });
      await tx.user.update({
        where: { id: userId },
        data: {
          email: deletedUserEmail(userId),
          name: DELETED_USER_NAME,
          passwordHash: unusableHash,
          status: 'SUSPENDED',
          isPlatformOperator: false,
        },
      });
      const now = this.clock.now();
      await tx.dataDeletion.create({
        data: {
          subject: 'USER',
          subjectId: userId,
          status: 'COMPLETED',
          requestedByUserId: principal.userId,
          requestedAt: now,
          closedByUserId: principal.userId,
          closedAt: now,
        },
      });
      await this.audit.recordIn(tx, {
        principal,
        workspaceId: null,
        action: 'user.deleted',
        targetType: 'user',
        targetId: userId,
        metadata: { workspaceIds: current.map((m) => m.workspaceId), revokedApiKeyIds: keys.map((k) => k.id) },
      });
      for (const { workspaceId } of current) {
        await this.audit.recordIn(tx, {
          principal,
          workspaceId,
          action: 'member.removed',
          targetType: 'user',
          targetId: userId,
          metadata: { accountDeleted: true },
        });
      }
      return { memberships: current, revokedKeys: keys };
    });
    for (const { workspaceId } of memberships) this.events.publish({ type: 'member.removed', workspaceId, userId });
    for (const key of revokedKeys) {
      this.events.publish({ type: 'apikey.revoked', workspaceId: key.workspaceId, apiKeyId: key.id });
    }
    this.events.publish({ type: 'user.deleted', userId });
  }

  // ---------- Repeatable part ----------

  /** Everything outside the identity tables. Idempotent; the purge job repeats it. */
  async purgeWorkspaceData(workspaceId: string): Promise<void> {
    // First, so billing closes the wallet without waiting for the files.
    this.events.publish({ type: 'workspace.deleted', workspaceId });
    try {
      // Payment proofs are financial records and stay.
      await this.storage.deleteAreas(workspaceId, ['documents', 'media', 'exports']);
    } catch (error) {
      this.logger.error(`files of deleted workspace ${workspaceId} remain, the purge job retries: ${describeError(error)}`);
    }
  }

  /** Repeat the purge for everything deleted since `since`. */
  async repeatPurges(since: Date): Promise<number> {
    const rows = await this.prisma.client.dataDeletion.findMany({
      where: { status: 'COMPLETED', closedAt: { gte: since } },
      orderBy: { closedAt: 'asc' },
    });
    for (const { subject, subjectId } of rows) {
      if (subject === 'WORKSPACE') await this.purgeWorkspaceData(subjectId);
      else this.events.publish({ type: 'user.deleted', userId: subjectId });
    }
    return rows.length;
  }

  // ---------- Helpers ----------

  private async creditOf(workspaceIds: string[]) {
    const credit = workspaceIds.length > 0 ? await this.billing.getWorkspaceCredit(workspaceIds) : new Map<string, never>();
    return new Map([...credit].map(([id, amounts]) => [id, creditDto(amounts)]));
  }

  private async closeRequest(
    tx: Prisma.TransactionClient,
    principal: SessionPrincipal,
    workspaceId: string,
    status: 'CANCELLED' | 'COMPLETED',
  ): Promise<void> {
    const { count } = await tx.dataDeletion.updateMany({
      where: openRequest(workspaceId),
      data: { status, closedAt: this.clock.now(), closedByUserId: principal.userId },
    });
    if (count === 0) throw AppError.conflict('DELETION_NOT_REQUESTED', 'There is no open deletion request');
  }

  private async assertNoCustomers(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
    const customers = await tx.workspace.findMany({ where: { resellerWorkspaceId: workspaceId }, select: { id: true } });
    const deleted = await tx.dataDeletion.count({
      where: { subject: 'WORKSPACE', status: 'COMPLETED', subjectId: { in: customers.map((c) => c.id) } },
    });
    if (customers.length > deleted) {
      throw AppError.conflict('RESELLER_HAS_CUSTOMERS', 'Unlink or delete the customers of this reseller first');
    }
  }

  private async assertAdminsLeft(
    tx: Prisma.TransactionClient,
    left: { workspaceId: string; workspace: { name: string } }[],
  ): Promise<void> {
    const orphaned: string[] = [];
    for (const { workspaceId, workspace } of left) {
      const admins = await tx.membership.count({
        where: { workspaceId, role: 'ADMIN', status: 'ACTIVE', user: { status: 'ACTIVE' } },
      });
      if (admins === 0) orphaned.push(workspace.name);
    }
    if (orphaned.length > 0) {
      throw AppError.conflict('LAST_ADMIN', 'Name another admin or delete the workspace first', { workspaces: orphaned });
    }
  }

  private async revokeKeys(tx: Prisma.TransactionClient, where: { workspaceId: string }): Promise<string[]> {
    const keys = await tx.apiKey.updateManyAndReturn({
      where: { ...where, status: 'ACTIVE' },
      data: { status: 'REVOKED', revokedAt: this.clock.now() },
      select: { id: true },
    });
    return keys.map((k) => k.id);
  }

  private recordWorkspace(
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

  private async toDto(row: DataDeletion): Promise<WorkspaceDeletionDto> {
    const [dto] = await this.toDtos([row]);
    return dto as WorkspaceDeletionDto;
  }

  private async toDtos(rows: DataDeletion[]): Promise<WorkspaceDeletionDto[]> {
    const open = rows.filter((r) => r.status === 'REQUESTED').map((r) => r.subjectId);
    const [credit, workspaces, users] = await Promise.all([
      this.creditOf(open),
      this.prisma.client.workspace.findMany({
        where: { id: { in: rows.map((r) => r.subjectId) } },
        select: { id: true, name: true },
      }),
      this.prisma.client.user.findMany({
        where: { id: { in: rows.map((r) => r.requestedByUserId) } },
        select: { id: true, name: true },
      }),
    ]);
    const names = new Map([...workspaces, ...users].map((r) => [r.id, r.name]));
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.subjectId,
      workspaceName: names.get(row.subjectId) ?? '',
      status: row.status,
      requestedByName: names.get(row.requestedByUserId) ?? null,
      requestedAt: row.requestedAt.toISOString(),
      closedAt: row.closedAt?.toISOString() ?? null,
      credit: row.status === 'REQUESTED' ? (credit.get(row.subjectId) ?? null) : null,
    }));
  }
}

const creditDto = ({ available, reserved }: WorkspaceCredit) => ({
  available: formatNanoUsd(available),
  reserved: formatNanoUsd(reserved),
});

function assertConfirmed(typed: string, expected: string): void {
  if (typed.trim() !== expected.trim()) {
    throw AppError.badRequest('CONFIRMATION_MISMATCH', 'The typed confirmation does not match');
  }
}
