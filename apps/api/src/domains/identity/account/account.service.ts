// The signed-in user's own account (profile, sessions, password) and password reset.
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  type ChangePasswordRequest,
  type Clock,
  type CreatedPasswordReset,
  type MeResponse,
  type PasswordResetConfirm,
  type PasswordResetRequested,
  type SessionDto,
  type SessionPrincipal,
  type UpdateProfileRequest,
} from '@muxai/contracts';
import type { Prisma, User } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { sha256Hex } from '../../../common/security/crypto.ts';
import { AuditService } from '../audit/audit.service.ts';
import { AttemptLimiter } from '../auth/attempt-limiter.ts';
import { AuthService } from '../auth/auth.service.ts';
import type { ClientInfo } from '../auth/client-info.ts';
import { OneTimeLinks } from '../auth/one-time-links.ts';
import { PasswordService } from '../auth/password.service.ts';
import { SessionService } from '../auth/session.service.ts';
import { lockUser } from '../database.ts';
import { MailQueue } from '../mail/mail-queue.ts';

export const RESET_TTL_MS = 3_600_000;

const invalidResetToken = () =>
  AppError.badRequest('INVALID_RESET_TOKEN', 'The reset link is invalid, expired or already used');

@Injectable()
export class AccountService implements OnModuleDestroy {
  private readonly logger = new Logger('AccountService');
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly passwords: PasswordService,
    private readonly limiter: AttemptLimiter,
    private readonly links: OneTimeLinks,
    private readonly mails: MailQueue,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async updateProfile(principal: SessionPrincipal, input: UpdateProfileRequest): Promise<MeResponse> {
    await this.prisma.client.$transaction(async (tx) => {
      // The status predicate keeps a late update from restoring the name of a deleted account.
      const user = await tx.user.findFirst({ where: { id: principal.userId, status: 'ACTIVE' } });
      const changed = (['name', 'locale'] as const).filter((f) => input[f] !== undefined && input[f] !== user?.[f]);
      if (!user || changed.length === 0) return;
      const { count } = await tx.user.updateMany({
        where: { id: principal.userId, status: 'ACTIVE' },
        data: Object.fromEntries(changed.map((field) => [field, input[field]])),
      });
      if (count === 0) return;
      // Field names only: audit entries outlive an account, its name must not.
      await this.audit.recordIn(tx, {
        principal,
        workspaceId: null,
        action: 'user.profile_updated',
        targetType: 'user',
        targetId: principal.userId,
        metadata: { fields: changed },
      });
    });
    return this.auth.me(principal);
  }

  async listSessions(principal: SessionPrincipal): Promise<SessionDto[]> {
    const rows = await this.sessions.listLive(principal.userId);
    return rows.map((row) => ({
      id: row.id,
      current: row.id === principal.sessionId,
      createdAt: row.createdAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
      expiresAt: row.idleExpiresAt.toISOString(),
      userAgent: row.userAgent,
      ip: row.ip,
    }));
  }

  async revokeSession(principal: SessionPrincipal, sessionId: string): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      if (!(await this.sessions.revokeOwn(tx, principal.userId, sessionId, 'revoked_by_user'))) {
        throw AppError.notFound('Session not found');
      }
      await this.record(tx, principal, 'auth.session_revoked', 'session', sessionId);
    });
  }

  async revokeOtherSessions(principal: SessionPrincipal): Promise<number> {
    return this.prisma.client.$transaction(async (tx) => {
      const count = await this.sessions.revokeAllForUser(tx, principal.userId, 'revoked_by_user', principal.sessionId);
      if (count > 0) await this.record(tx, principal, 'auth.other_sessions_revoked', 'user', principal.userId);
      return count;
    });
  }

  async changePassword(principal: SessionPrincipal, input: ChangePasswordRequest, client: ClientInfo): Promise<void> {
    await this.limiter.consume('password_change', client.ip, principal.userId);
    const user = await this.prisma.client.user.findUniqueOrThrow({ where: { id: principal.userId } });
    if (!(await this.passwords.verify(user.passwordHash, input.currentPassword))) {
      throw new AppError(403, 'WRONG_PASSWORD', 'The current password is incorrect');
    }
    await this.limiter.succeed('password_change', client.ip, principal.userId);
    const passwordHash = await this.passwords.hash(input.newPassword);
    await this.prisma.client.$transaction(async (tx) => {
      await this.setPassword(tx, principal.userId, passwordHash, 'password_changed', principal.sessionId);
      await this.record(tx, principal, 'auth.password_changed', 'user', principal.userId);
    });
  }

  /**
   * The link is created after the response is on its way, so neither content nor timing tells
   * whether the account exists. Without a mail service or the demo mailbox nothing could deliver
   * it, so none is created; operators issue links with `createResetLink`.
   */
  async requestReset(email: string, client: ClientInfo): Promise<PasswordResetRequested> {
    await this.limiter.consume('password_reset_request', client.ip, email);
    if (!this.mails.enabled && !this.links.mailboxEnabled) return { ok: true, delivery: 'none' };
    const work: Promise<void> = this.issueForEmail(email)
      .catch((error: unknown) => this.logger.error(`password reset failed: ${describeError(error)}`))
      .finally(() => this.pending.delete(work));
    this.pending.add(work);
    return { ok: true, delivery: this.mails.enabled ? 'mail' : 'dev_mailbox' };
  }

  /**
   * Operator only. With a mail service the link goes to the account's address and not to the
   * operator: whoever holds it can take over the account.
   */
  async createResetLink(principal: SessionPrincipal, userId: string): Promise<CreatedPasswordReset> {
    return this.prisma.client.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user) throw AppError.notFound('User not found');
      if (user.status !== 'ACTIVE') throw AppError.conflict('USER_NOT_ACTIVE', 'The user is not active');
      const { mailId, ...link } = await this.issue(tx, user, principal);
      await this.record(tx, principal, 'auth.password_reset_issued', 'user', userId, mailId ? { mailId } : undefined);
      return link;
    });
  }

  async confirmReset(input: PasswordResetConfirm, client: ClientInfo): Promise<void> {
    await this.limiter.consume('password_reset_confirm', client.ip, input.token);
    const usable = {
      tokenHash: sha256Hex(input.token),
      usedAt: null,
      expiresAt: { gt: this.clock.now() },
      user: { status: 'ACTIVE' },
    } satisfies Prisma.PasswordResetTokenWhereInput;
    const row = await this.prisma.client.passwordResetToken.findFirst({ where: usable });
    if (!row) throw invalidResetToken();
    const passwordHash = await this.passwords.hash(input.password);
    await this.prisma.client.$transaction(async (tx) => {
      await lockUser(tx, row.userId);
      // Exactly one request can claim the token.
      const { count } = await tx.passwordResetToken.updateMany({ where: usable, data: { usedAt: this.clock.now() } });
      if (count !== 1) throw invalidResetToken();
      await this.setPassword(tx, row.userId, passwordHash, 'password_reset');
      await this.audit.recordIn(
        tx,
        { principal: null, workspaceId: null, action: 'auth.password_reset', targetType: 'user', targetId: row.userId },
        { actorType: 'USER', actorId: row.userId },
      );
    });
  }

  /** Wait for reset links still being created (shutdown, tests). */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  private async issueForEmail(email: string): Promise<void> {
    const user = await this.prisma.client.user.findUnique({ where: { email } });
    if (user?.status !== 'ACTIVE') return;
    await this.prisma.client.$transaction((tx) => this.issue(tx, user, null));
  }

  private async issue(
    tx: Prisma.TransactionClient,
    user: User,
    operator: SessionPrincipal | null,
  ): Promise<CreatedPasswordReset & { mailId?: string }> {
    const mail = this.mails.enabled ? this.mails.newToken() : null;
    const { token, tokenHash } = mail ?? this.links.newToken();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + RESET_TTL_MS);
    await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash, createdAt: now, expiresAt } });
    if (mail) {
      const mailId = await this.mails.queue(null, { kind: 'PASSWORD_RESET', nonce: mail.nonce, locale: user.locale });
      return { resetUrl: null, expiresAt: expiresAt.toISOString(), mailId };
    }
    const resetUrl = this.links.url('reset-password', user.locale, token);
    // No workspace context: only an operator can read reset links in the mailbox.
    await this.links.recordMail(tx, {
      kind: 'PASSWORD_RESET',
      recipient: user.email,
      link: resetUrl,
      workspaceId: null,
      triggeredByUserId: operator?.userId ?? null,
    });
    return { resetUrl, expiresAt: expiresAt.toISOString() };
  }

  /** Every way to replace a password ends the other sessions and voids outstanding reset links. */
  private async setPassword(
    tx: Prisma.TransactionClient,
    userId: string,
    passwordHash: string,
    reason: string,
    keepSessionId?: string,
  ): Promise<void> {
    await tx.user.update({ where: { id: userId }, data: { passwordHash } });
    await tx.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: this.clock.now() } });
    await this.sessions.revokeAllForUser(tx, userId, reason, keepSessionId);
  }

  private record(
    tx: Prisma.TransactionClient,
    principal: SessionPrincipal,
    action: string,
    targetType: string,
    targetId: string,
    metadata?: Record<string, string>,
  ): Promise<void> {
    // Account actions belong to the person, not to the workspace that happens to be active.
    return this.audit.recordIn(tx, { principal, workspaceId: null, action, targetType, targetId, ...(metadata ? { metadata } : {}) });
  }
}
