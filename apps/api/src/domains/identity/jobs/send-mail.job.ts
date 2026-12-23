// Sends one mail with a single-use link (worker process). Never logs the link, the token or the
// address; outcomes go to the audit log, where the inviter or operator sees them.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { CLOCK, JOB_REGISTRY, type Clock, type JobEnvelope, type JobRegistry } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { sha256Hex } from '../../../common/security/crypto.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';
import { AuditService } from '../audit/audit.service.ts';
import { OneTimeLinks } from '../auth/one-time-links.ts';
import { MAIL_PORT, MailError, type MailPort } from '../mail/mail.port.ts';
import { MAIL_ACTIONS, MailQueue, SEND_MAIL_JOB, type SendMailPayload } from '../mail/mail-queue.ts';
import { invitationMail, passwordResetMail, type MailContent } from '../mail/templates.ts';

/** Waits before attempts 2 to 5: long enough for greylisting, over before a reset link expires. */
export const RETRY_DELAYS_MS = [10_000, 60_000, 300_000, 900_000] as const;

interface Prepared {
  to: string;
  content: MailContent;
  workspaceId: string | null;
  targetType: 'invitation' | 'user';
  targetId: string;
}

@Injectable()
export class SendMailJob implements OnModuleInit {
  private readonly logger = new Logger('IdentityMail');

  constructor(
    private readonly prisma: PrismaService,
    private readonly links: OneTimeLinks,
    private readonly audit: AuditService,
    private readonly queue: MailQueue,
    @Inject(MAIL_PORT) private readonly mail: MailPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register<SendMailPayload>(SEND_MAIL_JOB, (job) => this.run(job), { concurrency: 2 });
  }

  async run({ workspaceId, payload }: JobEnvelope<SendMailPayload>): Promise<void> {
    const prepared = await this.prepare(payload);
    if (!prepared) {
      // Used, revoked, replaced or rolled back; or, on the first attempt, not committed yet.
      if (payload.attempt === 1) await this.retry(workspaceId, payload);
      return;
    }
    try {
      await this.mail.send({ to: prepared.to, ...prepared.content });
    } catch (error) {
      const failure = error instanceof MailError ? error : new MailError('SERVER_UNAVAILABLE', false, 'UNKNOWN');
      const final = failure.permanent || payload.attempt > RETRY_DELAYS_MS.length;
      this.logger.warn(
        JSON.stringify({ msg: 'mail not delivered', mailId: payload.mailId, attempt: payload.attempt, final, code: failure.code }),
      );
      if (final) await this.record(payload, prepared, failure.reason);
      else await this.retry(workspaceId, payload);
      return;
    }
    await this.record(payload, prepared, null);
  }

  private retry(workspaceId: string | null, payload: SendMailPayload): Promise<void> {
    const delayMs = RETRY_DELAYS_MS[payload.attempt - 1] ?? 0;
    return this.queue.enqueue(workspaceId, { ...payload, attempt: payload.attempt + 1 }, delayMs);
  }

  /** The message for a link that still works, or null. */
  private async prepare({ kind, nonce, locale }: SendMailPayload): Promise<Prepared | null> {
    const tokens = new Map(this.queue.tokensOf(nonce).map((token) => [sha256Hex(token), token]));
    const tokenHash = { in: [...tokens.keys()] };
    const link = (page: 'invite' | 'reset-password', hash: string) =>
      this.links.url(page, locale, tokens.get(hash) ?? '');
    const expiresAt = { gt: this.clock.now() };
    if (kind === 'INVITATION') {
      const row = await this.prisma.client.invitation.findFirst({
        where: { tokenHash, acceptedAt: null, revokedAt: null, expiresAt, workspace: { status: 'ACTIVE' } },
        include: { workspace: { select: { name: true } }, invitedBy: { select: { name: true } } },
      });
      return (
        row && {
          to: row.email,
          content: invitationMail(locale, {
            workspaceName: row.workspace.name,
            inviterName: row.invitedBy?.name ?? null,
            link: link('invite', row.tokenHash),
            expiresAt: row.expiresAt,
          }),
          workspaceId: row.workspaceId,
          targetType: 'invitation',
          targetId: row.id,
        }
      );
    }
    const row = await this.prisma.client.passwordResetToken.findFirst({
      where: { tokenHash, usedAt: null, expiresAt, user: { status: 'ACTIVE' } },
      include: { user: { select: { email: true } } },
    });
    return (
      row && {
        to: row.user.email,
        content: passwordResetMail(locale, { link: link('reset-password', row.tokenHash), expiresAt: row.expiresAt }),
        workspaceId: null,
        targetType: 'user',
        targetId: row.userId,
      }
    );
  }

  private record({ kind, mailId }: SendMailPayload, target: Prepared, reason: string | null): Promise<void> {
    return this.audit.record({
      principal: null,
      workspaceId: target.workspaceId,
      action: reason === null ? MAIL_ACTIONS[kind].sent : MAIL_ACTIONS[kind].failed,
      targetType: target.targetType,
      targetId: target.targetId,
      metadata: { mailId, ...(reason === null ? {} : { reason }) },
    });
  }
}
