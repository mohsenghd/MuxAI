// Hourly removal of identity data nobody needs any more. Every step is a single idempotent
// statement, so retries and overlapping runs are harmless. The audit log is never touched.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { CLOCK, JOB_REGISTRY, type Clock, type JobRegistry } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';
import { LEGACY_CSRF } from '../auth/session.service.ts';
import { DeletionService } from '../deletion/deletion.service.ts';

export const PURGE_JOB = 'identity.purge';
const DAY = 24 * 3_600_000;
export const RETENTION_MS = {
  /** After the session ended: IP and user agent help to investigate an incident. */
  session: 30 * DAY,
  /** After use or expiry. */
  resetToken: 7 * DAY,
  /** After the invitation was closed or expired; the entry itself stays as history. */
  invitationToken: 7 * DAY,
  /** After creation. */
  devMail: 7 * DAY,
  /** How long deletions are announced again to the other domains. */
  repeatDeletion: 7 * DAY,
  /** Two years of activity figures. */
  activity: 731 * DAY,
} as const;

export interface PurgeResult {
  sessions: number;
  resetTokens: number;
  invitationTokens: number;
  devMails: number;
  activitySlots: number;
  repeatedDeletions: number;
}

@Injectable()
export class IdentityPurgeJob implements OnModuleInit {
  private readonly logger = new Logger('IdentityPurge');

  constructor(
    private readonly prisma: PrismaService,
    private readonly deletion: DeletionService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(PURGE_JOB, async () => void (await this.run()));
    this.jobs.schedule(PURGE_JOB, 3600);
  }

  async run(): Promise<PurgeResult> {
    const db = this.prisma.client;
    const before = (ms: number) => new Date(this.clock.now().getTime() - ms);
    const session = { lt: before(RETENTION_MS.session) };
    const reset = { lt: before(RETENTION_MS.resetToken) };
    const invitation = before(RETENTION_MS.invitationToken);

    const sessions = await db.session.deleteMany({
      where: { OR: [{ revokedAt: session }, { idleExpiresAt: session }, { absoluteExpiresAt: session }] },
    });
    const resetTokens = await db.passwordResetToken.deleteMany({
      where: { OR: [{ usedAt: reset }, { expiresAt: reset }] },
    });
    // CSRF tokens of sessions from before they were derived: a hash is enough to check them.
    await db.$executeRaw`
      UPDATE sessions SET csrf_secret = ${LEGACY_CSRF} || encode(sha256(convert_to(csrf_secret, 'UTF8')), 'hex')
      WHERE csrf_secret <> '' AND NOT starts_with(csrf_secret, ${LEGACY_CSRF})`;
    // The hash is replaced, not nulled: the column is unique and required. A resend still works.
    const invitationTokens = await db.$executeRaw`
      UPDATE invitations SET token_hash = 'purged:' || id
      WHERE token_hash NOT LIKE 'purged:%'
        AND (accepted_at < ${invitation} OR revoked_at < ${invitation} OR expires_at < ${invitation})`;
    const devMails = await db.devMail.deleteMany({ where: { createdAt: { lt: before(RETENTION_MS.devMail) } } });
    const activity = await db.activitySlot.deleteMany({ where: { slot: { lt: before(RETENTION_MS.activity) } } });
    const repeatedDeletions = await this.deletion.repeatPurges(before(RETENTION_MS.repeatDeletion));

    const result: PurgeResult = {
      sessions: sessions.count,
      resetTokens: resetTokens.count,
      invitationTokens,
      devMails: devMails.count,
      activitySlots: activity.count,
      repeatedDeletions,
    };
    if (Object.values(result).some((n) => n > 0)) this.logger.log(JSON.stringify({ msg: 'purged', ...result }));
    return result;
  }
}
