// SupplyDirectoryPort: read model of the inventory for routing, capacity and economics. It reports
// facts and decides nothing, except that a lifecycle transition is validated here.
import { Inject, Injectable } from '@nestjs/common';
import {
  AUDIT_PORT,
  type AccountOverageFacts,
  type AgreementView,
  type AuditPort,
  type CapacityScopes,
  type CommercialMode,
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
import { CONTRACTED_KIND, ConnectionLookup } from './connection-facts.ts';
import { CredentialsService } from './credentials.service.ts';
import { IdentityService } from './identity.service.ts';
import { LifecycleService, type TransitionResult } from './lifecycle.service.ts';
import { PoolsService } from './pools.service.ts';
import { chainOf } from './quota-group-chain.ts';
import { InventoryWork, iso, refused, type Tx } from './support.ts';

const termAt = (at: Date) => ({
  where: { startsAt: { lte: at }, endsAt: { gt: at } },
  select: { id: true, startsAt: true, endsAt: true },
});

/** Passes no gate: a prepaid mode, and no unit in which any limit could bound it. */
const NOTHING_KNOWN: AccountOverageFacts = {
  commercialMode: 'BUNDLE',
  overage: 'UNKNOWN',
  supplierHardStopAvailable: false,
  quotaReport: false,
  chargeUnits: [],
  modelIds: [],
  exclusiveUse: false,
  overflowCap: null,
};

@Injectable()
export class SupplyDirectoryService implements SupplyDirectoryPort {
  constructor(
    private readonly work: InventoryWork,
    private readonly agreements: AgreementsService,
    private readonly credentials: CredentialsService,
    private readonly lifecycle: LifecycleService,
    private readonly poolsService: PoolsService,
    private readonly identity: IdentityService,
    private readonly connections: ConnectionLookup,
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

  /** Asked for every request on supply capacity: account, term and connection in one query. */
  async capacityScopes(accountId: string): Promise<CapacityScopes | null> {
    const now = this.work.now();
    const [account] = await this.work.db.$queryRaw<
      {
        agreementId: string;
        quotaGroupId: string | null;
        maxConcurrency: number | null;
        termEndsAt: Date | null;
        hasProfile: boolean;
      }[]
    >`
      SELECT a.agreement_id AS "agreementId", a.quota_group_id AS "quotaGroupId",
             a.max_concurrency AS "maxConcurrency", 
             (c.provider_id IS NOT NULL OR p.id IS NOT NULL) AS "hasProfile",
             (SELECT t.ends_at FROM supply_terms t
               WHERE t.account_id = a.id AND t.starts_at <= ${now} AND t.ends_at > ${now}
               LIMIT 1) AS "termEndsAt"
      FROM supply_accounts a LEFT JOIN supply_connections c ON c.provider_id = a.provider_id
      LEFT JOIN gateway_providers p ON p.id = a.provider_id AND p.kind = ${CONTRACTED_KIND}
      WHERE a.id = ${accountId}`;
    if (!account) return null;
    const pools = await this.work.db.supplyPool.findMany({
      where: { members: { some: { accountId } } },
      select: { id: true, maxConcurrency: true },
    });
    const groups = (await this.groupChains([account.agreementId]))(account.quotaGroupId);
    const overage = account.hasProfile
      ? ((await this.overageFacts([accountId])).get(accountId) ?? null)
      : null;
    return {
      accountId,
      agreementId: account.agreementId,
      quotaGroupIds: groups.map((group) => group.id),
      accountMaxConcurrency: account.maxConcurrency,
      groupMaxConcurrency: Object.fromEntries(groups.map((g) => [g.id, g.maxConcurrency])),
      poolMaxConcurrency: Object.fromEntries(pools.map((pool) => [pool.id, pool.maxConcurrency])),
      termEndsAt: iso(account.termEndsAt),
      overage,
    };
  }

  /** One query after the other: inside a transaction there is a single connection. */
  async overageFacts(
    accountIds: readonly string[],
    options: { transaction?: unknown } = {},
  ): Promise<Map<string, AccountOverageFacts>> {
    const db = (options.transaction as Tx | undefined) ?? this.work.db;
    const facts = new Map<string, AccountOverageFacts>();
    if (accountIds.length === 0) return facts;
    // Most accounts have no profile: one query says so.
    const accounts = await db.$queryRaw<{ id: string; providerId: string }[]>`
      SELECT a.id, a.provider_id AS "providerId"
      FROM supply_accounts a LEFT JOIN supply_connections c ON c.provider_id = a.provider_id
      LEFT JOIN gateway_providers p ON p.id = a.provider_id AND p.kind = ${CONTRACTED_KIND}
      WHERE a.id = ANY (${[...accountIds]}) AND (c.provider_id IS NOT NULL OR p.id IS NOT NULL)`;
    if (accounts.length === 0) return facts;
    const connections = await this.connections.of(
      db,
      accounts.map(({ providerId }) => providerId),
    );
    const agreements = await db.supplierAgreement.findMany({
      where: { id: { in: [...connections.values()].map(({ agreementId }) => agreementId) } },
      select: { id: true, status: true, exclusiveUse: true, overflowCap: true },
    });
    const routes = await db.providerRoute.findMany({
      where: { providerId: { in: [...connections.keys()] }, enabled: true },
      select: { providerId: true, modelId: true },
      orderBy: { modelId: 'asc' },
    });
    for (const { id, providerId } of accounts) {
      const connection = connections.get(providerId);
      // Never left out: an account without facts counts as one without a profile.
      if (!connection || connection.unrecorded) {
        facts.set(id, NOTHING_KNOWN);
        continue;
      }
      const { profile, commercialMode, agreementId } = connection;
      // What is not approved states nothing.
      const terms = agreements.find((row) => row.id === agreementId && row.status === 'APPROVED');
      facts.set(id, {
        commercialMode,
        // A profile that is not in this build says nothing either: still under the gate.
        overage: profile?.overage ?? 'UNKNOWN',
        supplierHardStopAvailable: profile?.supplierHardStopAvailable ?? false,
        quotaReport: profile !== null && profile.quota !== null,
        chargeUnits: profile?.chargeUnits ?? [],
        modelIds: [
          ...new Set(
            routes.filter((row) => row.providerId === providerId).map(({ modelId }) => modelId),
          ),
        ],
        exclusiveUse: terms?.exclusiveUse ?? false,
        overflowCap: terms?.overflowCap ?? null,
      });
    }
    return facts;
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
    const connections = await this.work.db.supplyConnection.findMany({
      where: { providerId: { in: [...new Set(rows.map((row) => row.providerId))] } },
      select: { providerId: true, commercialMode: true },
    });
    const modes = new Map(connections.map((row) => [row.providerId, row.commercialMode]));
    return rows.map((row) => {
      const [term] = row.terms;
      const commercialMode = modes.get(row.providerId) as CommercialMode | undefined;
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
        routingEnabled: row.routingEnabled,
        supplyType: row.supplyType as SupplyType,
        dedicatedWorkspaceId: row.dedicatedWorkspaceId,
        currentTermId: term?.id ?? null,
        termStartsAt: iso(term?.startsAt ?? null),
        termEndsAt: iso(term?.endsAt ?? null),
        poolIds: row.memberships.map((member) => member.poolId),
        quotaGroupIds: chains(row.quotaGroupId).map((group) => group.id),
        archivedAt: iso(row.archivedAt),
        ...(commercialMode ? { commercialMode } : {}),
      };
    });
  }

  /** Archived accounts no longer count, but a credential that is still stored always does. */
  async providerUsage(
    providerId: string,
    options: { transaction?: unknown } = {},
  ): Promise<{ accounts: number; credentials: number }> {
    const db = (options.transaction as Tx | undefined) ?? this.work.db;
    // One after the other: a transaction has a single connection.
    const accounts = await db.supplyAccount.count({ where: { providerId, archivedAt: null } });
    const credentials = await db.supplyCredential.count({ where: { providerId } });
    return { accounts, credentials };
  }

  /** The answer and the log name no account: the caller serves the ordinary Providers screens. */
  credentialInInventory(
    credentials: Readonly<Record<string, string>>,
    options: { transaction?: unknown } = {},
  ): Promise<boolean> {
    const tx = options.transaction as Tx | undefined;
    return tx
      ? this.identity.isKnown(tx, credentials)
      : this.work.run(null, (work) => this.identity.isKnown(work.tx, credentials));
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
    return (id: string | null) => chainOf(groups, id);
  }
}
