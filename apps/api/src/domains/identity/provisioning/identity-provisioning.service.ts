// Provisioning for the seed, for tests and for create-operator.ts. No HTTP surface: callers are
// trusted code. The ensure* methods are idempotent; createOperator refuses instead.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, EVENT_BUS, type EventBus, type Locale, type WorkspaceRole } from '@muxai/contracts';
import type { Membership, User, Workspace } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditService } from '../audit/audit.service.ts';
import { PasswordService } from '../auth/password.service.ts';
import { fromAllowedModels } from '../model-access.ts';
import { ResellerLinks } from '../workspaces/reseller-links.ts';

export interface EnsureUserInput {
  email: string;
  name: string;
  /** Used only when the user is created; an existing password is never touched. */
  password: string;
  locale?: Locale;
  isPlatformOperator?: boolean;
}

export interface CreateOperatorInput {
  /** Validated and lower case (`emailSchema`). */
  email: string;
  /** Validated (`newPasswordSchema`). */
  password: string;
  /** Allows another operator next to an active one. */
  additional: boolean;
}

export interface EnsureWorkspaceInput {
  /** Stable ID that makes repeated calls idempotent. Omit to always create a new workspace. */
  id?: string;
  name: string;
  /** null = all models. Applied only when the workspace is created. */
  allowedModels?: string[] | null;
}

export interface EnsureMembershipInput {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  allowedModels?: string[] | null;
}

const WORKSPACE_ID = /^[A-Za-z0-9_-]{3,64}$/;

@Injectable()
export class IdentityProvisioningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly resellers: ResellerLinks,
    private readonly audit: AuditService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  /** Creates the user when the email is new; otherwise returns the existing user unchanged. */
  async ensureUser(input: EnsureUserInput): Promise<User> {
    const email = input.email.trim().toLowerCase();
    const db = this.prisma.client;
    const existing = await db.user.findUnique({ where: { email } });
    if (existing) return existing;
    await db.user.createMany({
      data: {
        email,
        name: input.name,
        passwordHash: await this.passwords.hash(input.password),
        locale: input.locale ?? 'fa',
        isPlatformOperator: input.isPlatformOperator ?? false,
      },
      skipDuplicates: true,
    });
    return db.user.findUniqueOrThrow({ where: { email } });
  }

  /**
   * Creates a platform operator without any membership, for a machine administrator at the command
   * line. Never changes an existing account.
   */
  async createOperator({ email, password, additional }: CreateOperatorInput): Promise<{ id: string }> {
    const passwordHash = await this.passwords.hash(password);
    return this.prisma.client.$transaction(async (tx) => {
      // Serializes concurrent runs, and grants or sign-ups that would change the two checks below.
      await tx.$executeRaw`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`;
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        throw AppError.conflict('EMAIL_EXISTS', 'An account with this email already exists; it was not changed');
      }
      const active = await tx.user.count({ where: { isPlatformOperator: true, status: 'ACTIVE' } });
      if (active > 0 && !additional) {
        throw AppError.conflict('OPERATOR_EXISTS', 'An active operator already exists; pass --additional to add one');
      }
      const user = await tx.user.create({
        data: { email, name: 'Platform operator', passwordHash, isPlatformOperator: true },
        select: { id: true },
      });
      await this.audit.recordIn(tx, {
        principal: null,
        workspaceId: null,
        action: 'operator.created',
        targetType: 'user',
        targetId: user.id,
        metadata: { source: 'cli', additional: active > 0 },
      });
      return user;
    });
  }

  /** Creates an ORGANIZATION workspace when `id` is new; otherwise returns the existing one. */
  async ensureWorkspace(input: EnsureWorkspaceInput): Promise<Workspace> {
    const db = this.prisma.client;
    const data = { name: input.name, type: 'ORGANIZATION' as const, ...fromAllowedModels(input.allowedModels) };
    if (input.id === undefined) {
      const created = await db.workspace.create({ data });
      this.events.publish({ type: 'workspace.created', workspaceId: created.id });
      return created;
    }
    if (!WORKSPACE_ID.test(input.id)) throw new Error('workspace ID must match [A-Za-z0-9_-]{3,64}');
    const { count } = await db.workspace.createMany({ data: { id: input.id, ...data }, skipDuplicates: true });
    if (count > 0) this.events.publish({ type: 'workspace.created', workspaceId: input.id });
    return db.workspace.findUniqueOrThrow({ where: { id: input.id } });
  }

  /** Ensures an ACTIVE-by-default membership with the given role. Never lifts a suspension. */
  async ensureMembership(input: EnsureMembershipInput): Promise<Membership> {
    const { workspaceId, userId, role } = input;
    const models = input.allowedModels === undefined ? {} : fromAllowedModels(input.allowedModels);
    return this.prisma.client.membership.upsert({
      where: { workspaceId_userId: { workspaceId, userId } },
      create: { workspaceId, userId, role, ...models },
      update: { role, ...models },
    });
  }

  async setReseller(workspaceId: string, isReseller: boolean): Promise<void> {
    await this.prisma.client.$transaction((tx) => this.resellers.setReseller(tx, workspaceId, isReseller));
  }

  async linkCustomer(resellerWorkspaceId: string, customerWorkspaceId: string): Promise<void> {
    await this.prisma.client.$transaction((tx) => this.resellers.link(tx, resellerWorkspaceId, customerWorkspaceId));
  }
}
