// SupplyDirectoryPort: read model of the inventory for routing, capacity and economics. It reports
// facts and decides nothing, except that a lifecycle transition is validated here.
import { Inject, Injectable } from '@nestjs/common';
import {
  AUDIT_PORT,
  type AgreementView,
  type AuditPort,
  type CapacityScopes,
  type SupplyAccountState,
  type SupplyAccountSummary,
  type SupplyDirectoryPort,
  type SupplyPoolSummary,
  type SupplySourcesResult,
  type SupplyType,
  type SupplyWorkspaceProfile,
  type TransitionCause,
  type TransitionOptions,
} from '@muxai/contracts';
import { agreementView, AgreementsService } from './agreements.service.ts';
import { CredentialsService } from './credentials.service.ts';
import { LifecycleService, type TransitionResult } from './lifecycle.service.ts';
import { PoolsService } from './pools.service.ts';
import { InventoryWork, iso, refused, type Tx } from './support.ts';

const termAt = (at: Date) => ({
  where: { startsAt: { lte: at }, endsAt: { gt: at } },
  select: { id: true, startsAt: true, endsAt: true },
});

@Injectable()
export class SupplyDirectoryService implements SupplyDirectoryPort {
  constructor(
    private readonly work: InventoryWork,
    private readonly agreements: AgreementsService,
    private readonly credentials: CredentialsService,
    private readonly lifecycle: LifecycleService,
    private readonly poolsService: PoolsService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
  ) {}

  async sourcesFor(input: {
    providerIds: readonly string[];
    modelId: string;
    workspaceId: string;
    at: Date;
    accountIds?: readonly string[];
  }): Promise<SupplySourcesResult> {
    const { modelId, accountIds } = input;
    const [workspace, members] = await Promise.all([
      this.poolsService.profile(input.workspaceId),
      input.providerIds.length === 0
        ? []
        : this.work.db.supplyPoolMember.findMany({
            where: {
              // "Could serve the model": the only facts applied here. Closed pools, wrong
              // states and foreign workspaces are reported, so that the router names the reason.
              pool: {
                status: { not: 'ARCHIVED' },
                OR: [{ modelsRestricted: false }, { modelIds: { has: modelId } }],
              },
              account: {
                ...(accountIds ? { id: { in: [...accountIds] } } : {}),
                providerId: { in: [...input.providerIds] },
                archivedAt: null,
                OR: [{ modelsRestricted: false }, { supportedModelIds: { has: modelId } }],
              },
            },
            include: {
              pool: true,
              account: {
                include: {
                  agreement: { include: { currentApproval: true } },
                  terms: termAt(input.at),
                },
              },
            },
            orderBy: [
              { pool: { priority: 'asc' } },
              { priority: 'asc' },
              { poolId: 'asc' },
              { accountId: 'asc' },
            ],
          }),
    ]);
    const chains = await this.groupChains(members.map((m) => m.account.agreementId));
    return {
      workspace,
      sources: members.map(({ pool, account, ...member }) => {
        const [term] = account.terms;
        return {
          providerId: account.providerId,
          supplyType: account.supplyType as SupplyType,
          accountId: account.id,
          accountState: account.state,
          routingEnabled: account.routingEnabled,
          dedicatedWorkspaceId: account.dedicatedWorkspaceId,
          termEndsAt: iso(term?.endsAt ?? null),
          termId: term?.id ?? null,
          hasCredential: account.credentialId !== null,
          supportedModelIds: account.modelsRestricted ? account.supportedModelIds : null,
          quotaGroupIds: chains(account.quotaGroupId).map((group) => group.id),
          agreement: agreementView(account.agreement),
          pool: {
            poolId: pool.id,
            poolStatus: pool.status,
            dedicatedWorkspaceId: pool.dedicatedWorkspaceId,
            authorizedWorkspaceIds: pool.workspacesRestricted ? pool.authorizedWorkspaceIds : null,
            sharedOverflowAllowed: pool.sharedOverflowAllowed,
            modelIds: pool.modelsRestricted ? pool.modelIds : null,
            poolPriority: pool.priority,
            maxConcurrency: pool.maxConcurrency,
            allowDegraded: pool.allowDegraded,
            weight: member.weight,
            memberPriority: member.priority,
            memberEnabled: member.enabled,
          },
        };
      }),
    };
  }

  credentialsOf(accountId: string): Promise<Record<string, string>> {
    return this.credentials.open(accountId);
  }

  agreement(agreementId: string): Promise<AgreementView | null> {
    return this.agreements.view(agreementId);
  }

  workspaceProfile(workspaceId: string): Promise<SupplyWorkspaceProfile> {
    return this.poolsService.profile(workspaceId);
  }

  async capacityScopes(accountId: string): Promise<CapacityScopes | null> {
    // Not findUnique: see AccountsService.find.
    const account = await this.work.db.supplyAccount.findFirst({
      where: { id: accountId },
      include: {
        terms: termAt(this.work.now()),
        memberships: { select: { pool: { select: { id: true, maxConcurrency: true } } } },
      },
    });
    if (!account) return null;
    const groups = (await this.groupChains([account.agreementId]))(account.quotaGroupId);
    return {
      accountId,
      agreementId: account.agreementId,
      quotaGroupIds: groups.map((group) => group.id),
      accountMaxConcurrency: account.maxConcurrency,
      groupMaxConcurrency: Object.fromEntries(groups.map((g) => [g.id, g.maxConcurrency])),
      poolMaxConcurrency: Object.fromEntries(
        account.memberships.map(({ pool }) => [pool.id, pool.maxConcurrency]),
      ),
      termEndsAt: iso(account.terms[0]?.endsAt ?? null),
    };
  }

  async pools(poolIds?: readonly string[]): Promise<SupplyPoolSummary[]> {
    const rows = await this.work.db.supplyPool.findMany({
      where: poolIds ? { id: { in: [...poolIds] } } : { status: { not: 'ARCHIVED' } },
      select: {
        id: true,
        name: true,
        status: true,
        dedicatedWorkspaceId: true,
        _count: { select: { members: true } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return rows.map(({ _count, ...pool }) => ({ ...pool, memberCount: _count.members }));
  }

  async quotaGroupExists(quotaGroupId: string): Promise<boolean> {
    return (await this.work.db.supplyQuotaGroup.count({ where: { id: quotaGroupId } })) > 0;
  }

  async accountSummaries(accountIds?: readonly string[]): Promise<SupplyAccountSummary[]> {
    const rows = await this.work.db.supplyAccount.findMany({
      where: accountIds ? { id: { in: [...accountIds] } } : {},
      include: {
        supplier: { select: { name: true } },
        plan: { select: { name: true } },
        terms: termAt(this.work.now()),
        memberships: { select: { poolId: true }, orderBy: { poolId: 'asc' } },
      },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
    });
    const chains = await this.groupChains(rows.map((row) => row.agreementId));
    return rows.map((row) => {
      const [term] = row.terms;
      return {
        id: row.id,
        displayName: row.displayName,
        supplierId: row.supplierId,
        supplierName: row.supplier.name,
        agreementId: row.agreementId,
        providerId: row.providerId,
        planId: row.planId,
        planName: row.plan?.name ?? null,
        state: row.state,
        supplyType: row.supplyType as SupplyType,
        dedicatedWorkspaceId: row.dedicatedWorkspaceId,
        currentTermId: term?.id ?? null,
        termStartsAt: iso(term?.startsAt ?? null),
        termEndsAt: iso(term?.endsAt ?? null),
        poolIds: row.memberships.map((member) => member.poolId),
        quotaGroupIds: chains(row.quotaGroupId).map((group) => group.id),
        archivedAt: iso(row.archivedAt),
      };
    });
  }

  /** Archived accounts no longer count, but a credential that is still stored always does. */
  async providerUsage(providerId: string): Promise<{ accounts: number; credentials: number }> {
    const [accounts, credentials] = await Promise.all([
      this.work.db.supplyAccount.count({ where: { providerId, archivedAt: null } }),
      this.work.db.supplyCredential.count({ where: { providerId } }),
    ]);
    return { accounts, credentials };
  }

  /**
   * With `transaction` the change commits with the caller's work, and the caller publishes
   * `supply.account_state_changed` after its commit; without it this method does.
   */
  async transition(
    accountId: string,
    to: SupplyAccountState,
    cause: TransitionCause,
    options: TransitionOptions = {},
  ): Promise<TransitionResult> {
    // Archiving checks for held capacity and closes memberships: only the operator endpoint does.
    if (to === 'ARCHIVED')
      throw refused('transition:ARCHIVED', { code: 'OPERATOR_REVIEW_REQUIRED' });
    // The contract cannot name Prisma types; this is where the caller's client is restored.
    const tx = options.transaction as Tx | undefined;
    if (!tx)
      return this.work.run(null, (work) =>
        this.lifecycle.apply(work, accountId, to, cause, options.expectedFrom),
      );
    return this.lifecycle.apply(
      {
        tx,
        note: (action, targetType, targetId, metadata = {}) =>
          this.audit.record(
            { principal: null, workspaceId: null, action, targetType, targetId, metadata },
            { transaction: tx },
          ),
        publish: () => undefined,
      },
      accountId,
      to,
      cause,
      options.expectedFrom,
    );
  }

  /** Nearest group first, then its ancestors. */
  private async groupChains(agreementIds: string[]) {
    const groups = new Map(
      agreementIds.length === 0
        ? []
        : (
            await this.work.db.supplyQuotaGroup.findMany({
              where: { agreementId: { in: [...new Set(agreementIds)] } },
              select: { id: true, parentGroupId: true, maxConcurrency: true },
            })
          ).map((group) => [group.id, group] as const),
    );
    return (id: string | null) => {
      const chain: { id: string; maxConcurrency: number | null }[] = [];
      // Bounded by the number of groups, also if a cycle ever got into the data.
      for (let at = id; at !== null && chain.length < groups.size;) {
        const group = groups.get(at);
        if (!group) break;
        chain.push(group);
        at = group.parentGroupId;
      }
      return chain;
    };
  }
}
