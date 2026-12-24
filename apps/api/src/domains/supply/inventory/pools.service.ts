// Capacity pools, shared quota groups and the operator's supply facts about workspaces.
import { Injectable } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import type {
  ApiPage,
  CreateQuotaGroup,
  CreateSupplyPool,
  PageQuery,
  Principal,
  SetPoolMember,
  SetWorkspaceProfile,
  SupplyPoolDto,
  SupplyPoolMemberDto,
  SupplyPoolQuery,
  SupplyQuotaGroupDto,
  SupplyWorkspaceProfile,
  SupplyWorkspaceProfileDto,
  UpdateQuotaGroup,
  UpdateSupplyPool,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { LimitsInForceService, lockGroupLinks } from './limits-in-force.service.ts';
import {
  defined,
  InventoryWork,
  operatorId,
  refused,
  unknownReference,
  type Tx,
} from './support.ts';

const POOL = { _count: { select: { members: true } } } as const;
const MEMBER = {
  account: { select: { displayName: true, state: true, routingEnabled: true } },
} as const;
const GROUP = { _count: { select: { accounts: true } } } as const;

@Injectable()
export class PoolsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly limits: LimitsInForceService,
  ) {}

  async list(query: SupplyPoolQuery): Promise<ApiPage<SupplyPoolDto>> {
    const rows = await this.work.db.supplyPool.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(query.search ? { name: { contains: query.search, mode: 'insensitive' } } : {}),
        ...afterCursor('createdAt', query.cursor),
      },
      include: POOL,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (row) => row.createdAt, poolDto);
  }

  async get(id: string): Promise<SupplyPoolDto> {
    const row = await this.work.db.supplyPool.findUnique({ where: { id }, include: POOL });
    if (!row) throw AppError.notFound();
    return poolDto(row);
  }

  async create(principal: Principal, input: CreateSupplyPool): Promise<SupplyPoolDto> {
    await this.assertPoolReferences(input);
    const { name, ...fields } = input;
    return this.work.run(principal, async ({ tx, note }) => {
      const row = await tx.supplyPool.create({
        data: { name, ...poolColumns(fields) },
        include: POOL,
      });
      await note('supply.pool.created', 'supply_pool', row.id, { changes: input });
      return poolDto(row);
    });
  }

  async update(principal: Principal, id: string, input: UpdateSupplyPool): Promise<SupplyPoolDto> {
    await this.assertPoolReferences(input);
    return this.work.run(principal, async ({ tx, note }) => {
      const current = await lockPool(tx, id);
      if (current.status === 'ARCHIVED') throw refused('edit', { code: 'POOL_CLOSED' });
      const row = await tx.supplyPool.update({
        where: { id },
        data: poolColumns(input),
        include: POOL,
      });
      await note('supply.pool.updated', 'supply_pool', id, { changes: input });
      return poolDto(row);
    });
  }

  async members(poolId: string): Promise<SupplyPoolMemberDto[]> {
    await this.get(poolId);
    const rows = await this.work.db.supplyPoolMember.findMany({
      where: { poolId },
      include: MEMBER,
      orderBy: [{ priority: 'asc' }, { accountId: 'asc' }],
    });
    return rows.map(memberDto);
  }

  async setMember(
    principal: Principal,
    poolId: string,
    accountId: string,
    input: SetPoolMember,
  ): Promise<SupplyPoolMemberDto> {
    return this.work.run(principal, async ({ tx, note }) => {
      const pool = await lockPool(tx, poolId);
      if (pool.status === 'ARCHIVED')
        throw AppError.conflict('POOL_CLOSED', 'The pool is archived.');
      const account = await tx.supplyAccount.findUnique({ where: { id: accountId } });
      if (!account) throw AppError.notFound();
      if (account.state === 'ARCHIVED') throw refused('add_member', { code: 'ACCOUNT_ARCHIVED' });
      if (
        pool.eligibleSupplierIds.length > 0 &&
        !pool.eligibleSupplierIds.includes(account.supplierId)
      )
        throw AppError.conflict(
          'POOL_SUPPLIER',
          'This pool does not take accounts of that supplier.',
        );
      if (
        pool.dedicatedWorkspaceId !== null &&
        account.dedicatedWorkspaceId !== null &&
        pool.dedicatedWorkspaceId !== account.dedicatedWorkspaceId
      )
        throw AppError.conflict(
          'POOL_WORKSPACE',
          'The pool and the account are dedicated to different workspaces.',
        );
      const row = await tx.supplyPoolMember.upsert({
        where: { poolId_accountId: { poolId, accountId } },
        create: { poolId, accountId, ...input },
        update: input,
        include: MEMBER,
      });
      await note('supply.pool.member_set', 'supply_pool', poolId, { accountId, ...input });
      return memberDto(row);
    });
  }

  async removeMember(principal: Principal, poolId: string, accountId: string): Promise<void> {
    await this.work.run(principal, async ({ tx, note }) => {
      const { count } = await tx.supplyPoolMember.deleteMany({ where: { poolId, accountId } });
      if (count === 0) throw AppError.notFound();
      await note('supply.pool.member_removed', 'supply_pool', poolId, { accountId });
    });
  }

  async quotaGroups(agreementId?: string): Promise<SupplyQuotaGroupDto[]> {
    const rows = await this.work.db.supplyQuotaGroup.findMany({
      where: agreementId ? { agreementId } : {},
      include: GROUP,
      orderBy: [{ agreementId: 'asc' }, { name: 'asc' }],
    });
    return rows.map(groupDto);
  }

  async createQuotaGroup(
    principal: Principal,
    input: CreateQuotaGroup,
  ): Promise<SupplyQuotaGroupDto> {
    const { agreementId, parentGroupId } = input;
    if (!(await this.work.db.supplierAgreement.findUnique({ where: { id: agreementId } })))
      throw unknownReference('agreementId');
    return this.work.run(principal, async ({ tx, note }) => {
      if (parentGroupId) {
        await lockGroupLinks(tx, agreementId);
        await assertParent(tx, agreementId, parentGroupId, null);
      }
      const row = await tx.supplyQuotaGroup.create({ data: defined(input), include: GROUP });
      await note('supply.quota_group.created', 'supply_quota_group', row.id, { changes: input });
      return groupDto(row);
    });
  }

  async updateQuotaGroup(
    principal: Principal,
    id: string,
    input: UpdateQuotaGroup,
  ): Promise<SupplyQuotaGroupDto> {
    const current = await this.work.db.supplyQuotaGroup.findUnique({ where: { id } });
    if (!current) throw AppError.notFound();
    return this.work.run(principal, async ({ tx, note }) => {
      const { parentGroupId } = input;
      if (parentGroupId !== undefined) await lockGroupLinks(tx, current.agreementId);
      if (parentGroupId) await assertParent(tx, current.agreementId, parentGroupId, id);
      if (parentGroupId !== undefined)
        await this.limits.assertMayChangeParent(tx, current, parentGroupId);
      const row = await tx.supplyQuotaGroup.update({
        where: { id },
        data: defined(input),
        include: GROUP,
      });
      await note('supply.quota_group.updated', 'supply_quota_group', id, { changes: input });
      return groupDto(row);
    });
  }

  /** Port view: an unclassified workspace has no segment, no tags and no dedicated capacity. */
  async profile(workspaceId: string): Promise<SupplyWorkspaceProfile> {
    const row = await this.work.db.supplyWorkspaceProfile.findUnique({ where: { workspaceId } });
    return {
      workspaceId,
      segment: row?.segment ?? null,
      dataTags: row?.dataTags ?? [],
      dedicatedMode: (row?.dedicatedMode ??
        'SHARED_ONLY') as SupplyWorkspaceProfile['dedicatedMode'],
    };
  }

  async listProfiles(page: PageQuery): Promise<ApiPage<SupplyWorkspaceProfileDto>> {
    const rows = await this.work.db.supplyWorkspaceProfile.findMany({
      where: page.cursor ? { workspaceId: { gt: page.cursor } } : {},
      orderBy: { workspaceId: 'asc' },
      take: page.limit + 1,
    });
    const visible = rows.slice(0, page.limit);
    const names = await this.work.workspaceNames(visible.map((row) => row.workspaceId));
    return {
      data: visible.map((row) => ({
        workspaceId: row.workspaceId,
        workspaceName: names.get(row.workspaceId) ?? null,
        segment: row.segment,
        dataTags: row.dataTags,
        dedicatedMode: row.dedicatedMode as SupplyWorkspaceProfile['dedicatedMode'],
        updatedAt: row.updatedAt.toISOString(),
      })),
      nextCursor: rows.length > page.limit ? (visible.at(-1)?.workspaceId ?? null) : null,
    };
  }

  async getProfile(workspaceId: string): Promise<SupplyWorkspaceProfileDto> {
    const name = (await this.work.workspaceNames([workspaceId])).get(workspaceId);
    if (name === undefined) throw AppError.notFound();
    const row = await this.work.db.supplyWorkspaceProfile.findUnique({ where: { workspaceId } });
    return {
      ...(await this.profile(workspaceId)),
      workspaceName: name,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  async setProfile(
    principal: Principal,
    workspaceId: string,
    input: SetWorkspaceProfile,
  ): Promise<SupplyWorkspaceProfileDto> {
    await this.getProfile(workspaceId);
    const data = { ...input, updatedByUserId: operatorId(principal) };
    await this.work.run(principal, async ({ tx, note }) => {
      await tx.supplyWorkspaceProfile.upsert({
        where: { workspaceId },
        create: { workspaceId, ...data },
        update: data,
      });
      await note('supply.workspace_profile.set', 'workspace', workspaceId, { ...input });
    });
    return this.getProfile(workspaceId);
  }

  private async assertPoolReferences(input: UpdateSupplyPool): Promise<void> {
    await this.work.assertWorkspaces('dedicatedWorkspaceId', [input.dedicatedWorkspaceId]);
    await this.work.assertWorkspaces('authorizedWorkspaceIds', input.authorizedWorkspaceIds ?? []);
    const suppliers = [...new Set(input.eligibleSupplierIds ?? [])];
    if (suppliers.length === 0) return;
    const found = await this.work.db.supplier.count({ where: { id: { in: suppliers } } });
    if (found !== suppliers.length) throw unknownReference('eligibleSupplierIds');
  }
}

async function lockPool(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM supply_pools WHERE id = ${id} FOR UPDATE`;
  const row = await tx.supplyPool.findUnique({ where: { id } });
  if (!row) throw AppError.notFound();
  return row;
}

/**
 * The parent is in the same agreement and not below the group itself. The caller holds
 * `lockGroupLinks`: two concurrent moves could each look fine and close a cycle together.
 */
async function assertParent(
  tx: Tx,
  agreementId: string,
  parentId: string,
  groupId: string | null,
): Promise<void> {
  const groups = await tx.supplyQuotaGroup.findMany({ where: { agreementId } });
  const parents = new Map(groups.map((group) => [group.id, group.parentGroupId]));
  if (!parents.has(parentId)) throw unknownReference('parentGroupId');
  for (let at: string | null = parentId; at !== null; at = parents.get(at) ?? null)
    if (at === groupId)
      throw AppError.badRequest('QUOTA_GROUP_CYCLE', 'A group cannot be inside itself.');
}

function poolColumns({ authorizedWorkspaceIds, modelIds, ...rest }: UpdateSupplyPool) {
  return defined({
    ...rest,
    workspacesRestricted:
      authorizedWorkspaceIds === undefined ? undefined : authorizedWorkspaceIds !== null,
    authorizedWorkspaceIds: authorizedWorkspaceIds === null ? [] : authorizedWorkspaceIds,
    modelsRestricted: modelIds === undefined ? undefined : modelIds !== null,
    modelIds: modelIds === null ? [] : modelIds,
  });
}

function poolDto(row: Prisma.SupplyPoolGetPayload<{ include: typeof POOL }>): SupplyPoolDto {
  const closed = row.status === 'ARCHIVED';
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    dedicatedWorkspaceId: row.dedicatedWorkspaceId,
    sharedOverflowAllowed: row.sharedOverflowAllowed,
    authorizedWorkspaceIds: row.workspacesRestricted ? row.authorizedWorkspaceIds : null,
    modelIds: row.modelsRestricted ? row.modelIds : null,
    eligibleSupplierIds: row.eligibleSupplierIds,
    priority: row.priority,
    maxConcurrency: row.maxConcurrency,
    allowDegraded: row.allowDegraded,
    memberCount: row._count.members,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    allowedActions: ['edit', 'add_member'].map((action) =>
      closed
        ? { action, allowed: false, disabledReason: { code: 'POOL_CLOSED' } }
        : { action, allowed: true },
    ),
  };
}

function memberDto(
  row: Prisma.SupplyPoolMemberGetPayload<{ include: typeof MEMBER }>,
): SupplyPoolMemberDto {
  return {
    poolId: row.poolId,
    accountId: row.accountId,
    accountName: row.account.displayName,
    accountState: row.account.state,
    routingEnabled: row.account.routingEnabled,
    weight: row.weight,
    standby: row.weight === 0,
    priority: row.priority,
    enabled: row.enabled,
  };
}

function groupDto(
  row: Prisma.SupplyQuotaGroupGetPayload<{ include: typeof GROUP }>,
): SupplyQuotaGroupDto {
  return {
    id: row.id,
    agreementId: row.agreementId,
    parentGroupId: row.parentGroupId,
    name: row.name,
    maxConcurrency: row.maxConcurrency,
    notes: row.notes,
    accountCount: row._count.accounts,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
