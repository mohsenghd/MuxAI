// Queues mail with single-use links and tells how each delivery went.
//
// A queued job holds a random nonce, never the token: the token is an HMAC of the nonce under a
// key derived from API_KEY_PEPPER. The queue table, a database dump or the audit log therefore
// contain nothing that opens a link, and every retry sends the same link.
//
// There is no delivery column. The audit entry of the action that issued a link carries a random
// `mailId`; the worker writes the outcome as another audit entry with the same `mailId`.
import { createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, JOB_REGISTRY, type Clock, type JobRegistry, type Locale, type MailDelivery } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { randomToken, sha256Hex } from '../../../common/security/crypto.ts';
import { purposeKeys } from '../../../common/security/key-ring.ts';
import { ENV } from '../../../common/tokens.ts';
import { AttemptLimiter } from '../auth/attempt-limiter.ts';
import { MAIL_PORT, type MailPort } from './mail.port.ts';

export const SEND_MAIL_JOB = 'identity.send-mail';
export type MailKind = 'INVITATION' | 'PASSWORD_RESET';

export interface SendMailPayload {
  kind: MailKind;
  mailId: string;
  nonce: string;
  locale: Locale;
  /** Counted here because a handler cannot see the attempts of the queue. Starts at 1. */
  attempt: number;
}

export const MAIL_ACTIONS = {
  INVITATION: {
    issued: ['invitation.created', 'invitation.resent'],
    sent: 'invitation.mail_sent',
    failed: 'invitation.mail_failed',
  },
  PASSWORD_RESET: {
    issued: ['auth.password_reset_issued'],
    sent: 'auth.password_reset_mail_sent',
    failed: 'auth.password_reset_mail_failed',
  },
} as const;

/** Jobs are queued inside the transaction that creates the link; this lets it commit first. */
const COMMIT_DELAY_MS = 1000;
/** Every retry ends well before this; without a result by then, no worker handled the message. */
export const UNPROCESSED_AFTER_MS = 3_600_000;

@Injectable()
export class MailQueue {
  private readonly keys: readonly [Buffer, ...Buffer[]];

  constructor(
    private readonly prisma: PrismaService,
    private readonly limiter: AttemptLimiter,
    @Inject(ENV) env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(MAIL_PORT) private readonly mail: MailPort,
  ) {
    this.keys = purposeKeys(env, 'muxai:mail-link:v1');
  }

  get enabled(): boolean {
    return this.mail.enabled;
  }

  newToken(): { token: string; tokenHash: string; nonce: string } {
    const nonce = randomToken();
    const token = tokenOf(this.keys[0], nonce);
    return { token, tokenHash: sha256Hex(token), nonce };
  }

  /** One per pepper: a message queued before a rotation belongs to a link of the old one. */
  tokensOf(nonce: string): string[] {
    return this.keys.map((key) => tokenOf(key, nonce));
  }

  /** Keeps a workspace from being used to flood an address, or many addresses. */
  async limitInvitation(userId: string, workspaceId: string, recipient: string): Promise<void> {
    await this.limiter.consume('invitation_mail', userId, `${workspaceId}:${recipient}`);
  }

  /**
   * Returns the ID for the audit entry of the action. Safe inside the transaction that stores the
   * token: after a rollback the job finds no link and ends.
   */
  async queue(workspaceId: string | null, mail: { kind: MailKind; nonce: string; locale: Locale }): Promise<string> {
    const mailId = randomToken().slice(0, 22);
    await this.enqueue(workspaceId, { ...mail, mailId, attempt: 1 }, COMMIT_DELAY_MS);
    return mailId;
  }

  async enqueue(workspaceId: string | null, payload: SendMailPayload, delayMs: number): Promise<void> {
    await this.jobs.enqueue(SEND_MAIL_JOB, { workspaceId, payload }, { delayMs });
  }

  /** Latest mail of each target; targets whose latest link was handed over have none. */
  async deliveries(kind: MailKind, targetIds: string[], since: Date): Promise<Map<string, MailDelivery>> {
    const result = new Map<string, MailDelivery>();
    if (!this.enabled || targetIds.length === 0) return result;
    const { issued, sent, failed } = MAIL_ACTIONS[kind];
    const entries = await this.prisma.client.auditLogEntry.findMany({
      where: { action: { in: [...issued, sent, failed] }, targetId: { in: targetIds }, occurredAt: { gte: since } },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { action: true, targetId: true, occurredAt: true, metadata: true },
    });
    const outcomes = new Map<string, MailDelivery>();
    for (const entry of entries) {
      const { mailId, reason } = entry.metadata as { mailId?: string; reason?: string };
      if (!mailId || (entry.action !== sent && entry.action !== failed)) continue;
      outcomes.set(mailId, {
        status: entry.action === sent ? 'SENT' : 'FAILED',
        reason: entry.action === sent ? null : reason === 'RECIPIENT_REJECTED' ? reason : 'SERVER_UNAVAILABLE',
        at: entry.occurredAt.toISOString(),
      });
    }
    for (const entry of entries) {
      if (entry.targetId === null || entry.action === sent || entry.action === failed) continue;
      const { mailId } = entry.metadata as { mailId?: string };
      if (mailId) result.set(entry.targetId, outcomes.get(mailId) ?? this.pending(entry.occurredAt));
      else result.delete(entry.targetId);
    }
    return result;
  }

  private pending(issuedAt: Date): MailDelivery {
    const at = issuedAt.toISOString();
    return this.clock.now().getTime() - issuedAt.getTime() > UNPROCESSED_AFTER_MS
      ? { status: 'FAILED', reason: 'NOT_PROCESSED', at }
      : { status: 'QUEUED', reason: null, at };
  }
}

function tokenOf(key: Buffer, nonce: string): string {
  return createHmac('sha256', key).update(nonce, 'utf8').digest('base64url');
}
