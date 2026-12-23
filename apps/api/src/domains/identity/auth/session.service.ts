// Opaque server-side sessions. Only the SHA-256 of the cookie token is stored.
import { createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, type Clock } from '@muxai/contracts';
import type { Prisma, Session, User } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { constantTimeEqual, randomToken, sha256Hex } from '../../../common/security/crypto.ts';
import { purposeKeys } from '../../../common/security/key-ring.ts';
import { ENV } from '../../../common/tokens.ts';

export type SessionWithUser = Session & { user: User };

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MINUTE_MS = 60_000;
/** Marks the hash of a CSRF token from before tokens were derived. */
export const LEGACY_CSRF = 'sha256:';

@Injectable()
export class SessionService {
  private readonly idleMs: number;
  private readonly absoluteMs: number;
  private readonly touchMs: number;
  private readonly csrfKeys: readonly [Buffer, ...Buffer[]];

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) env: Env,
  ) {
    this.idleMs = env.SESSION_IDLE_MINUTES * MINUTE_MS;
    this.absoluteMs = env.SESSION_ABSOLUTE_HOURS * 60 * MINUTE_MS;
    this.touchMs = Math.min(MINUTE_MS, this.idleMs / 4);
    this.csrfKeys = purposeKeys(env, 'muxai:csrf:v1');
  }

  /** Always a fresh token: a pre-login cookie can never become an authenticated one. */
  async create(
    tx: Prisma.TransactionClient,
    input: {
      userId: string;
      activeWorkspaceId: string | null;
      userAgent: string | null;
      ip: string | null;
      /** The second factor was checked just now. */
      secondFactor?: boolean;
    },
  ): Promise<{ token: string; session: Session }> {
    const now = this.clock.now().getTime();
    const token = randomToken();
    const session = await tx.session.create({
      data: {
        tokenHash: sha256Hex(token),
        csrfSecret: '', // derived, see csrfToken
        secondFactorAt: input.secondFactor ? new Date(now) : null,
        userId: input.userId,
        activeWorkspaceId: input.activeWorkspaceId,
        userAgent: input.userAgent?.slice(0, 400) ?? null,
        ip: input.ip,
        createdAt: new Date(now),
        lastSeenAt: new Date(now),
        idleExpiresAt: new Date(Math.min(now + this.idleMs, now + this.absoluteMs)),
        absoluteExpiresAt: new Date(now + this.absoluteMs),
      },
    });
    return { token, session };
  }

  /** Derived from the session ID under a server key, so the database holds nothing that passes. */
  csrfToken(sessionId: string): string {
    return csrfOf(this.csrfKeys[0], sessionId);
  }

  acceptsCsrf(session: Pick<Session, 'id' | 'csrfSecret'>, token: string): boolean {
    if (this.csrfKeys.some((key) => constantTimeEqual(token, csrfOf(key, session.id)))) return true;
    // A page opened before the upgrade still sends the random token of its session.
    const { csrfSecret } = session;
    if (csrfSecret === '') return false;
    const stored = csrfSecret.startsWith(LEGACY_CSRF) ? csrfSecret : LEGACY_CSRF + sha256Hex(csrfSecret);
    return constantTimeEqual(LEGACY_CSRF + sha256Hex(token), stored);
  }

  /** The live session for a cookie token, or null. Slides the idle expiry. */
  async resolve(token: string): Promise<SessionWithUser | null> {
    if (!TOKEN.test(token)) return null;
    const session = await this.prisma.client.session.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { user: true },
    });
    if (!session || session.revokedAt || session.user.status !== 'ACTIVE') return null;
    const now = this.clock.now().getTime();
    if (now >= session.idleExpiresAt.getTime() || now >= session.absoluteExpiresAt.getTime()) return null;

    if (now - session.lastSeenAt.getTime() >= this.touchMs) {
      await this.prisma.client.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: {
          lastSeenAt: new Date(now),
          idleExpiresAt: new Date(Math.min(now + this.idleMs, session.absoluteExpiresAt.getTime())),
        },
      });
    }
    return session;
  }

  async revokeByToken(tx: Prisma.TransactionClient, token: string, reason: string): Promise<void> {
    if (!TOKEN.test(token)) return;
    await this.revokeWhere(tx, { tokenHash: sha256Hex(token) }, reason);
  }

  async revoke(tx: Prisma.TransactionClient, sessionId: string, reason: string): Promise<void> {
    await this.revokeWhere(tx, { id: sessionId }, reason);
  }

  /** False when the user has no such live session. */
  async revokeOwn(tx: Prisma.TransactionClient, userId: string, sessionId: string, reason: string): Promise<boolean> {
    return (await this.revokeWhere(tx, { id: sessionId, userId }, reason)) > 0;
  }

  /** Returns how many live sessions ended. */
  async revokeAllForUser(
    tx: Prisma.TransactionClient,
    userId: string,
    reason: string,
    exceptSessionId?: string,
  ): Promise<number> {
    return this.revokeWhere(tx, { userId, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) }, reason);
  }

  /**
   * End the workspace context of a suspended or removed member. A session belongs to the person,
   * who may be active elsewhere, so it stays signed in without an active workspace.
   */
  async detachFromWorkspace(tx: Prisma.TransactionClient, userId: string, workspaceId: string): Promise<void> {
    await tx.session.updateMany({
      where: { userId, activeWorkspaceId: workspaceId, revokedAt: null },
      data: { activeWorkspaceId: null },
    });
  }

  async listLive(userId: string): Promise<Session[]> {
    return this.prisma.client.session.findMany({
      where: { userId, ...this.live() },
      orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
    });
  }

  private live() {
    const now = this.clock.now();
    return { revokedAt: null, idleExpiresAt: { gt: now }, absoluteExpiresAt: { gt: now } };
  }

  private async revokeWhere(
    tx: Prisma.TransactionClient,
    where: Prisma.SessionWhereInput,
    reason: string,
  ): Promise<number> {
    const { count } = await tx.session.updateMany({
      where: { AND: [where, this.live()] },
      data: { revokedAt: this.clock.now(), revokedReason: reason },
    });
    return count;
  }
}

function csrfOf(key: Buffer, sessionId: string): string {
  return createHmac('sha256', key).update(sessionId, 'utf8').digest('base64url');
}
