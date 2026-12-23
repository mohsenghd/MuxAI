import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { AppError, type LoginRequest, type MembershipDto, type MeResponse, type SessionPrincipal } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ENV } from '../../../common/tokens.ts';
import { AuditService } from '../audit/audit.service.ts';
import { shareWorkspacesOf } from '../database.ts';
import type { ClientInfo } from './client-info.ts';
import { PasswordService } from './password.service.ts';
import { SecondFactorService } from './second-factor.service.ts';
import { SessionService } from './session.service.ts';
import { SignInLimiter } from './sign-in-limiter.ts';

const invalidCredentials = () => new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly limiter: SignInLimiter,
    private readonly secondFactor: SecondFactorService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async login(
    input: LoginRequest,
    client: ClientInfo,
    previousToken: string | undefined,
  ): Promise<{ token: string; me: MeResponse }> {
    await this.limiter.attempt(client.ip, input.email);

    const user = await this.prisma.client.user.findUnique({ where: { email: input.email } });
    const valid = await this.passwords.verify(user?.passwordHash ?? null, input.password);
    if (!user || !valid) {
      // Written for unknown emails too, so both failures do the same work.
      await this.recordFailure(user?.id ?? null, 'invalid_credentials');
      throw invalidCredentials();
    }
    if (user.status !== 'ACTIVE') {
      await this.recordFailure(user.id, 'account_suspended');
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended');
    }
    await this.limiter.succeed(client.ip, input.email);
    return this.secondFactor.signIn(user.id, input.code, client, async (tx, secondFactor) => {
      // The account was deleted or got another password while this waited for its row.
      const { id, passwordHash } = user;
      if ((await tx.user.count({ where: { id, passwordHash, status: 'ACTIVE' } })) === 0) throw invalidCredentials();
      if (previousToken) await this.sessions.revokeByToken(tx, previousToken, 'replaced');
      return this.openSession(tx, user.id, client, { secondFactor });
    });
  }

  /**
   * Create a session for a user whose identity was just proven (password or invitation token), in
   * the transaction that uses up the proof: a code or a link must not be spent without a session.
   */
  async openSession(
    tx: Prisma.TransactionClient,
    userId: string,
    client: ClientInfo,
    { preferredWorkspaceId, secondFactor = false }: { preferredWorkspaceId?: string; secondFactor?: boolean },
  ): Promise<{ token: string; me: MeResponse }> {
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    const memberships = await this.listMemberships(userId, tx);
    const active = memberships.filter((m) => m.status === 'ACTIVE');
    const preferred = active.find((m) => m.workspaceId === preferredWorkspaceId) ?? active[0];
    const activeWorkspaceId = preferred?.workspaceId ?? null;

    const { token, session } = await this.sessions.create(tx, { userId, activeWorkspaceId, secondFactor, ...client });
    await this.audit.recordIn(
      tx,
      {
        principal: null,
        workspaceId: activeWorkspaceId,
        action: 'auth.login',
        targetType: 'session',
        targetId: session.id,
      },
      { actorType: 'USER', actorId: userId },
    );
    return {
      token,
      me: this.toMe(user, memberships, session.activeWorkspaceId, session.id),
    };
  }

  async logout(principal: SessionPrincipal): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      await this.sessions.revoke(tx, principal.sessionId, 'logout');
      await this.audit.recordIn(tx, {
        principal,
        workspaceId: principal.workspaceId || null,
        action: 'auth.logout',
        targetType: 'session',
        targetId: principal.sessionId,
      });
    });
  }

  async me(principal: SessionPrincipal): Promise<MeResponse> {
    const session = await this.prisma.client.session.findUnique({
      where: { id: principal.sessionId },
      include: { user: true },
    });
    if (!session) throw AppError.unauthenticated();
    const memberships = await this.listMemberships(principal.userId);
    return this.toMe(session.user, memberships, session.activeWorkspaceId, session.id);
  }

  /** 404 for unknown, foreign and suspended workspaces alike. */
  async switchWorkspace(principal: SessionPrincipal, workspaceId: string): Promise<MeResponse> {
    const memberships = await this.listMemberships(principal.userId);
    if (!memberships.some((m) => m.workspaceId === workspaceId && m.status === 'ACTIVE')) {
      throw AppError.notFound('Workspace not found');
    }
    await this.prisma.client.$transaction(async (tx) => {
      await shareWorkspacesOf(tx, principal.userId);
      const { count } = await tx.session.updateMany({
        where: {
          id: principal.sessionId,
          revokedAt: null,
          OR: [{ activeWorkspaceId: null }, { activeWorkspaceId: { not: workspaceId } }],
        },
        data: { activeWorkspaceId: workspaceId },
      });
      if (count === 0) return;
      // Without a workspace, because the entry names two: neither admin learns about the other one.
      await this.audit.recordIn(tx, {
        principal,
        workspaceId: null,
        action: 'auth.workspace_switched',
        targetType: 'workspace',
        targetId: workspaceId,
        metadata: { from: principal.workspaceId || null },
      });
    });
    return this.me(principal);
  }

  private async recordFailure(userId: string | null, reason: string): Promise<void> {
    await this.audit.record({
      principal: null,
      workspaceId: null,
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: userId,
      metadata: { reason },
    });
  }

  private async listMemberships(
    userId: string,
    db: Pick<Prisma.TransactionClient, 'membership'> = this.prisma.client,
  ): Promise<MembershipDto[]> {
    const rows = await db.membership.findMany({
      where: { userId },
      include: { workspace: { select: { name: true, isReseller: true, status: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      workspaceId: row.workspaceId,
      workspaceName: row.workspace.name,
      role: row.role,
      isReseller: row.workspace.isReseller,
      status: row.status === 'ACTIVE' && row.workspace.status === 'ACTIVE' ? 'ACTIVE' : 'SUSPENDED',
    }));
  }

  private toMe(
    user: { id: string; email: string; name: string; locale: 'fa' | 'en'; isPlatformOperator: boolean },
    memberships: MembershipDto[],
    activeWorkspaceId: string | null,
    sessionId: string,
  ): MeResponse {
    const usable = memberships.some((m) => m.workspaceId === activeWorkspaceId && m.status === 'ACTIVE');
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        locale: user.locale,
        isPlatformOperator: user.isPlatformOperator,
      },
      memberships,
      activeWorkspaceId: usable ? activeWorkspaceId : null,
      csrfToken: this.sessions.csrfToken(sessionId),
      mode: this.env.MUXAI_MODE,
    };
  }
}
