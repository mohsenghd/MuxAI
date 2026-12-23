// Opaque server-side sessions. Only the SHA-256 of the cookie token is stored.
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, type Clock } from '@muxai/contracts';
import type { Prisma, Session, User } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { randomToken, sha256Hex } from '../../../common/security/crypto.ts';
import { ENV } from '../../../common/tokens.ts';

export type SessionWithUser = Session & { user: User };

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MINUTE_MS = 60_000;

@Injectable()
export class SessionService {
  private readonly idleMs: number;
  private readonly absoluteMs: number;
  private readonly touchMs: number;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) env: Env,
  ) {
    this.idleMs = env.SESSION_IDLE_MINUTES * MINUTE_MS;
    this.absoluteMs = env.SESSION_ABSOLUTE_HOURS * 60 * MINUTE_MS;
    this.touchMs = Math.min(MINUTE_MS, this.idleMs / 4);
  }

  /** Always a fresh token: a pre-login cookie can never become an authenticated one. */
  async create(
    tx: Prisma.TransactionClient,
    input: { userId: string; activeWorkspaceId: string | null; userAgent: string | null; ip: string | null },
  ): Promise<{ token: string; session: Session }> {
    const now = this.clock.now().getTime();
    const token = randomToken();
    const session = await tx.session.create({
      data: {
        tokenHash: sha256Hex(token),
        csrfSecret: randomToken(),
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

  async revokeByToken(token: string, reason: string): Promise<void> {
    if (!TOKEN.test(token)) return;
    await this.revokeWhere(this.prisma.client, { tokenHash: sha256Hex(token) }, reason);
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
