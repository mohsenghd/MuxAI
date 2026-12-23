// Idempotent provisioning for the seed and for tests. No HTTP surface: callers are trusted code.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, EVENT_BUS, type EventBus, type Locale, type WorkspaceRole } from '@muxai/contracts';
import { Prisma, type Membership, type User, type Workspace } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { PasswordService } from '../auth/password.service.ts';
import { fromAllowedModels } from '../model-access.ts';

export interface EnsureUserInput {
  email: string;
  name: string;
  /** Used only when the user is created; an existing password is never touched. */
  password: string;
  locale?: Locale;
  isPlatformOperator?: boolean;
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

interface LockedWorkspace {
  id: string;
  is_reseller: boolean;
  reseller_workspace_id: string | null;
}

@Injectable()
export class IdentityProvisioningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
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

  /** A reseller's customer cannot become a reseller; a reseller with customers cannot stop being one. */
  async setReseller(workspaceId: string, isReseller: boolean): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const [workspace] = await this.lock(tx, [workspaceId]);
      if (!workspace) throw AppError.notFound('Workspace not found');
      if (workspace.is_reseller === isReseller) return;
      if (isReseller && workspace.reseller_workspace_id) {
        throw AppError.conflict('RESELLER_NESTING', 'A customer of a reseller cannot be a reseller');
      }
      if (!isReseller && (await tx.workspace.count({ where: { resellerWorkspaceId: workspaceId } })) > 0) {
        throw AppError.conflict('RESELLER_HAS_CUSTOMERS', 'The reseller still has customers');
      }
      await tx.workspace.update({ where: { id: workspaceId }, data: { isReseller } });
    });
  }

  /** Links a customer to a reseller. Moving a customer between resellers is refused. */
  async linkCustomer(resellerWorkspaceId: string, customerWorkspaceId: string): Promise<void> {
    if (resellerWorkspaceId === customerWorkspaceId) {
      throw AppError.conflict('RESELLER_NESTING', 'A workspace cannot be its own reseller');
    }
    await this.prisma.client.$transaction(async (tx) => {
      const rows = await this.lock(tx, [resellerWorkspaceId, customerWorkspaceId]);
      const reseller = rows.find((r) => r.id === resellerWorkspaceId);
      const customer = rows.find((r) => r.id === customerWorkspaceId);
      if (!reseller || !customer) throw AppError.notFound('Workspace not found');
      if (!reseller.is_reseller) throw AppError.conflict('NOT_A_RESELLER', 'The parent workspace is not a reseller');
      if (customer.is_reseller) {
        throw AppError.conflict('RESELLER_NESTING', 'A reseller cannot be a customer of another reseller');
      }
      if (customer.reseller_workspace_id === resellerWorkspaceId) return;
      if (customer.reseller_workspace_id) {
        throw AppError.conflict('ALREADY_LINKED', 'The workspace already belongs to another reseller');
      }
      await tx.workspace.update({ where: { id: customerWorkspaceId }, data: { resellerWorkspaceId } });
    });
  }

  /** Row locks in ID order, so concurrent links cannot deadlock or race a reseller change. */
  private lock(tx: Prisma.TransactionClient, ids: string[]): Promise<LockedWorkspace[]> {
    return tx.$queryRaw<LockedWorkspace[]>`
      SELECT id, is_reseller, reseller_workspace_id FROM workspaces
      WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  }
}
