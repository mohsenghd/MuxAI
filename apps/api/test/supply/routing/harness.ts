// The real gateway, router, database, Redis and synthetic supplier (over HTTP), with in-memory
// fakes of the inventory, capacity and economics ports.
import { Global, Module } from '@nestjs/common';
import {
  SUPPLY_CAPACITY_PORT,
  SUPPLY_COST_PORT,
  SUPPLY_DIRECTORY_PORT,
  type AccountOverageFacts,
  type AgreementView,
  type CapacityOverage,
  type CapacityRefusalReason,
  type EnforcementHoldCause,
  type QuotaWindowView,
  type CapacityReserveInput,
  type CapacitySettleInput,
  type EffectiveUnitCosts,
  type SupplyAccountState,
  type SupplyCapacityPort,
  type SupplyCostPort,
  type SupplyDirectoryPort,
  type SupplyPoolMembershipView,
  type SupplySourceView,
  type SupplyWorkspaceProfile,
  type TransitionCause,
} from '@muxai/contracts';
import { SYNTHETIC_PROVIDER } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type AccountSpec,
  type GroupSpec,
  type SyntheticSupplier,
} from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { PRICE_LIMITS_PORT, type PriceLimit } from '../../../src/domains/billing/supply-ports.ts';
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
import { RoutingPoliciesService } from '../../../src/domains/gateway/supply/routing-policies.service.ts';
import { SupplyRoutingModule } from '../../../src/domains/supply/routing/routing.module.ts';
import { startHarness, type Harness } from '../../gateway/harness.ts';

const CONTROL_TOKEN = 'routing-suite-control-token';
const DAY = 86_400_000;
export const MODEL = 'synthetic-chat-large';
const ZERO = { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };

export const agreement = (extra: Partial<AgreementView> = {}): AgreementView => ({
  id: 'agr_1',
  supplierId: 'sup_1',
  status: 'APPROVED',
  validFrom: new Date(Date.now() - DAY).toISOString(),
  validTo: null,
  apiDistributionAllowed: true,
  studioUseAllowed: true,
  capacitySharing: 'UNRESTRICTED',
  customerScope: 'ANY',
  permittedSegments: [],
  permittedWorkspaceIds: [],
  dataRequirements: [],
  permittedRoutingStrategies: null,
  documentRef: 'contract-1',
  approvedBy: 'operator',
  approvedAt: new Date(Date.now() - DAY).toISOString(),
  ...extra,
});

export class FakeDirectory {
  agreements = new Map<string, AgreementView>();
  views: SupplySourceView[] = [];
  keys = new Map<string, string>();
  profile: Partial<SupplyWorkspaceProfile> = {};
  transitions: { accountId: string; to: SupplyAccountState; cause: TransitionCause }[] = [];
  usage = { accounts: 0, credentials: 0 };
  /** Accounts that may go on beyond their bundle. */
  hybrid = new Set<string>();
  broken = false;
  /** The profile of the workspace alone cannot be read. */
  profileBroken = false;
  /** Pools without any account. */
  emptyPools: string[] = [];
  /** `accountIds` of every question for sources. */
  asked: (readonly string[] | undefined)[] = [];

  readonly port: Partial<SupplyDirectoryPort> = {
    sourcesFor: async ({ providerIds, workspaceId, accountIds }) => {
      this.asked.push(accountIds);
      if (this.broken) throw new Error('inventory is down');
      return {
        workspace: this.workspace(workspaceId),
        sources: this.views
          .filter(
            (view) =>
              providerIds.includes(view.providerId) &&
              (!accountIds || accountIds.includes(view.accountId)),
          )
          .map((view) => ({
            ...view,
            agreement: this.agreements.get(view.agreement.id) ?? view.agreement,
          })),
      };
    },
    credentialsOf: async (accountId) => {
      const apiKey = this.keys.get(accountId);
      if (!apiKey) throw new Error('no credential');
      return { apiKey };
    },
    agreement: async (id) => this.agreements.get(id) ?? null,
    overageFacts: async (ids) => {
      const commercialMode = (id: string) =>
        this.hybrid.has(id) ? ('HYBRID' as const) : ('PREPAID_BUNDLE' as const);
      return new Map(
        ids.map((id) => [id, { commercialMode: commercialMode(id) } as AccountOverageFacts]),
      );
    },
    workspaceProfile: async (workspaceId) => {
      if (this.profileBroken) throw new Error('inventory is down');
      return this.workspace(workspaceId);
    },
    pools: async (poolIds) =>
      [...new Set([...this.views.map((view) => view.pool.poolId), ...this.emptyPools])]
        .filter((id) => !poolIds || poolIds.includes(id))
        .map((id) => ({
          id,
          name: id,
          status: 'ACTIVE' as const,
          dedicatedWorkspaceId: null,
          memberCount: this.views.filter((view) => view.pool.poolId === id).length,
        })),
    accountSummaries: async (ids) =>
      this.views
        .filter((view) => !ids || ids.includes(view.accountId))
        .map((view) => ({
          id: view.accountId,
          displayName: `Account ${view.accountId}`,
          supplierId: 'sup_1',
          supplierName: 'Synthetic',
          agreementId: view.agreement.id,
          providerId: view.providerId,
          planId: null,
          planName: null,
          state: view.accountState,
          routingEnabled: view.routingEnabled,
          supplyType: view.supplyType,
          dedicatedWorkspaceId: view.dedicatedWorkspaceId,
          currentTermId: view.termId,
          termStartsAt: null,
          termEndsAt: view.termEndsAt,
          poolIds: [view.pool.poolId],
          quotaGroupIds: view.quotaGroupIds,
          archivedAt: null,
        })),
    providerUsage: async () => {
      if (this.broken) throw new Error('inventory is down');
      return this.usage;
    },
    transition: async (accountId, to, cause, options) => {
      const view = this.views.find((v) => v.accountId === accountId);
      const from = view?.accountState ?? 'ACTIVE';
      if (options?.expectedFrom && !options.expectedFrom.includes(from))
        return { changed: false, from };
      this.transitions.push({ accountId, to, cause });
      if (view) view.accountState = to;
      return { changed: from !== to, from };
    },
  };

  private workspace(workspaceId: string): SupplyWorkspaceProfile {
    return {
      workspaceId,
      segment: null,
      dataTags: [],
      dedicatedMode: 'SHARED_ONLY',
      ...this.profile,
    };
  }
}

export class FakeCapacity {
  reserves: CapacityReserveInput[] = [];
  /** Reservation ID -> what closed it. Exactly one entry each is the invariant under test. */
  readonly closings = new Map<string, ('settle' | 'release')[]>();
  readonly dispatched = new Set<string>();
  settles: CapacitySettleInput[] = [];
  holds: { scope: string; scopeId: string; cause: string }[] = [];
  refuse = new Map<string, CapacityRefusalReason>();
  reserveFails = false;
  /** Asked without the wish to reserve anything. */
  dryRuns: CapacityReserveInput[] = [];
  /** What `availability` answers; an account that is not here has no figures. */
  figures = new Map<
    string,
    {
      utilizationBps?: number;
      available?: bigint;
      allowance?: bigint;
      inFlight?: number;
      /** Windows of requests instead of the one of the account; the same ID is the same window. */
      windows?: Pick<
        QuotaWindowView,
        'definitionId' | 'available' | 'usableAllowance' | 'renews' | 'overflowMetered'
      >[];
    }
  >();
  /** The sweeper took the reservation before the dispatch. */
  sweeps = false;
  /** What `settle` says about the part beyond the bundle. */
  overage: CapacityOverage | null = null;
  settleFails = false;

  readonly port: Partial<SupplyCapacityPort> = {
    reserve: async (input) => {
      if (this.reserveFails) throw new Error('engine is down');
      (input.dryRun ? this.dryRuns : this.reserves).push(input);
      const accountId = input.source.accountId ?? '';
      const reason = this.refuse.get(accountId);
      if (reason) return { ok: false, reason, limitedBy: { kind: 'none' }, resetsAt: null };
      if (input.dryRun) return { ok: true, reservationId: '', expiresAt: '' };
      const reservationId = `cap:${input.requestId}:${input.attempt}`;
      // The key is the idempotency key of the engine: using it twice would be a defect.
      if (this.closings.has(reservationId)) throw new Error(`${reservationId} reserved twice`);
      this.closings.set(reservationId, []);
      return { ok: true, reservationId, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
    markDispatched: async (id) => {
      if (this.sweeps) return false;
      this.dispatched.add(id);
      return true;
    },
    settle: async (input) => {
      if (this.settleFails) throw new Error('engine is down');
      this.settles.push(input);
      this.closings.get(input.reservationId)?.push('settle');
      return {
        state: 'SETTLED',
        usageSource: 'SUPPLIER_RESPONSE' as never,
        confidence: 'HIGH',
        ...(this.overage ? { overage: this.overage } : {}),
      };
    },
    release: async (id) => {
      if (this.dispatched.has(id)) throw new Error(`${id} released after its dispatch`);
      this.closings.get(id)?.push('release');
    },
    availability: async (accountIds) =>
      new Map(
        accountIds.map((accountId) => {
          const {
            utilizationBps = 0,
            allowance = 1_000n,
            available = allowance,
            inFlight = 0,
            windows,
          } = this.figures.get(accountId) ?? {};
          const reason = this.refuse.get(accountId);
          const own = {
            definitionId: `q_${accountId}`,
            available,
            usableAllowance: allowance,
            renews: true,
            overflowMetered: false,
          };
          return [
            accountId,
            {
              accountId,
              admits: !reason,
              refusal: reason
                ? { reason, limitedBy: { kind: 'none' as const }, resetsAt: null }
                : null,
              inFlight,
              maxConcurrency: null,
              windows: (windows ?? [own]).map(
                (window) =>
                  ({ ...window, unit: 'REQUESTS', lastSyncAt: null }) as unknown as QuotaWindowView,
              ),
              tightest: { definitionId: 'q', remaining: available, utilizationBps },
              confidence: 'HIGH' as const,
              holds: this.holds.flatMap(({ scopeId, cause }, i) =>
                scopeId === accountId
                  ? [
                      {
                        id: `hold_${i + 1}`,
                        scope: 'ACCOUNT' as const,
                        scopeId,
                        cause: cause as EnforcementHoldCause,
                        originAccountId: accountId,
                        incidentId: null,
                        placedAt: '',
                      },
                    ]
                  : [],
              ),
            },
          ];
        }),
      ),
    placeHold: async ({ scope, scopeId, cause }) => {
      this.holds.push({ scope, scopeId, cause });
      return `hold_${this.holds.length}`;
    },
  };

  /** Accounts in the order they were asked. */
  get asked(): string[] {
    return this.reserves.map((input) => input.source.accountId ?? '');
  }
}

export class FakeCost {
  costs: EffectiveUnitCosts | null = {
    unitCosts: { input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 1n },
    incrementalUnitCosts: ZERO,
    costRateId: 'rate_1',
  };
  /** Per account; the others cost `costs`. */
  own = new Map<string, bigint>();
  /** The accounts of every question for rates. */
  asked: (readonly string[])[] = [];
  readonly port: Partial<SupplyCostPort> = {
    effectiveUnitCostsOf: async (accountIds) => {
      this.asked.push(accountIds);
      if (!this.costs) return new Map();
      const { costs } = this;
      return new Map(
        accountIds.map((id) => {
          const rate = this.own.get(id);
          if (rate === undefined) return [id, costs];
          const unitCosts = { input: rate, cachedInput: rate, cacheWrite: rate, output: rate };
          return [id, { ...costs, unitCosts }];
        }),
      );
    },
  };
}

export interface MemberOptions extends Omit<Partial<SupplySourceView>, 'pool' | 'agreement'> {
  pool?: Partial<SupplyPoolMembershipView>;
  agreementId?: string;
  supplier?: Partial<AccountSpec>;
}

export interface Supply {
  h: Harness;
  supplier: SyntheticSupplier;
  control: ReturnType<typeof syntheticControl>;
  directory: FakeDirectory;
  capacity: FakeCapacity;
  cost: FakeCost;
  /** Registers accounts at the supplier and in the inventory. */
  members(accounts: Record<string, MemberOptions>, groups?: GroupSpec[]): Promise<void>;
  strategy(poolId: string, strategy: string, config?: object): Promise<void>;
  /** Activates a hybrid policy for `MODEL`. */
  hybrid(policy: string, config?: object): Promise<void>;
  /** What billing would say about the price of `MODEL`. */
  limits: PriceLimit[];
  reset(): Promise<void>;
  close(): Promise<void>;
  attempts(requestId: unknown): ReturnType<Harness['prisma']['gatewayAttempt']['findMany']>;
}

export async function startSupply(
  options: { without?: ('directory' | 'capacity' | 'cost')[]; mode?: 'demo' | 'live' } = {},
): Promise<Supply> {
  const supplier = await startSyntheticSupplier({ port: 0, controlToken: CONTROL_TOKEN });
  const control = syntheticControl(supplier.url, CONTROL_TOKEN);
  const directory = new FakeDirectory();
  const capacity = new FakeCapacity();
  const cost = new FakeCost();
  const limits: PriceLimit[] = [];
  const ports = [
    { name: 'directory', provide: SUPPLY_DIRECTORY_PORT, useValue: directory.port },
    { name: 'capacity', provide: SUPPLY_CAPACITY_PORT, useValue: capacity.port },
    { name: 'cost', provide: SUPPLY_COST_PORT, useValue: cost.port },
    { name: 'prices', provide: PRICE_LIMITS_PORT, useValue: { limits: async () => limits } },
  ].filter(({ name }) => !(options.without as string[] | undefined)?.includes(name));

  @Global()
  @Module({
    providers: ports.map(({ provide, useValue }) => ({ provide, useValue })),
    exports: ports.map(({ provide }) => provide),
  })
  class FakeSupplyModule {}

  const h = await startHarness({
    imports: [FakeSupplyModule, SupplyRoutingModule],
    env: { SYNTHETIC_SUPPLIER_URL: supplier.url },
    ...(options.mode ? { mode: options.mode } : {}),
  });

  const activate = async (
    scope: 'POOL' | 'MODEL',
    scopeId: string,
    strategy: string,
    config: object = {},
  ): Promise<void> => {
    await h.prisma.supplyRoutingPolicy.create({
      data: {
        scope,
        scopeId,
        version: 1,
        strategy,
        config,
        status: 'ACTIVE',
        activeKey: `${scope}:${scopeId}`,
        activatedAt: new Date(),
      },
    });
    await h.app.get(RoutingPoliciesService).changed();
  };

  const supply: Supply = {
    h,
    supplier,
    control,
    directory,
    capacity,
    cost,
    members: async (accounts, groups = []) => {
      const created = await control.accounts({
        groups,
        accounts: Object.entries(accounts).map(([id, { supplier: spec }]) => ({ id, ...spec })),
      });
      for (const { id, apiKey } of created) directory.keys.set(id, apiKey);
      for (const [accountId, options] of Object.entries(accounts)) {
        const { pool, agreementId = 'agr_1', supplier: _spec, ...extra } = options;
        const terms = directory.agreements.get(agreementId) ?? agreement({ id: agreementId });
        directory.agreements.set(agreementId, terms);
        directory.views.push({
          providerId: SYNTHETIC_PROVIDER.id,
          supplyType: 'SUBSCRIPTION_CAPACITY',
          accountId,
          accountState: 'ACTIVE',
          routingEnabled: true,
          dedicatedWorkspaceId: null,
          termEndsAt: new Date(Date.now() + 30 * DAY).toISOString(),
          termId: `term_${accountId}`,
          hasCredential: true,
          supportedModelIds: null,
          quotaGroupIds: [],
          agreement: terms,
          pool: {
            poolId: 'pool_1',
            poolStatus: 'ACTIVE',
            dedicatedWorkspaceId: null,
            authorizedWorkspaceIds: null,
            sharedOverflowAllowed: false,
            modelIds: null,
            poolPriority: 100,
            maxConcurrency: null,
            allowDegraded: false,
            weight: 1,
            memberPriority: 100,
            memberEnabled: true,
            ...pool,
          },
          ...extra,
        });
      }
    },
    strategy: (poolId, strategy, config) => activate('POOL', poolId, strategy, config),
    hybrid: (policy, config) => activate('MODEL', MODEL, policy, config),
    limits,
    reset: async () => {
      await h.prisma.$executeRawUnsafe(
        'TRUNCATE supply_incidents, supply_routing_policies, supply_routing_decisions, supply_source_checks',
      );
      await h.resetRedis();
      await h.app.get(RoutingPoliciesService).changed();
      await control.reset();
      h.billing.reset();
      h.fakes.events.length = 0;
      Object.assign(directory, {
        agreements: new Map(),
        views: [],
        keys: new Map(),
        profile: {},
        transitions: [],
        usage: { accounts: 0, credentials: 0 },
        hybrid: new Set(),
        broken: false,
        profileBroken: false,
        emptyPools: [],
        asked: [],
      });
      Object.assign(capacity, {
        reserves: [],
        settles: [],
        holds: [],
        refuse: new Map(),
        dryRuns: [],
        figures: new Map(),
        reserveFails: false,
        sweeps: false,
        overage: null,
        settleFails: false,
      });
      capacity.closings.clear();
      capacity.dispatched.clear();
      Object.assign(cost, { costs: new FakeCost().costs, own: new Map() });
      limits.length = 0;
      h.fakes.audits.length = 0;
      h.fakes.now = null;
    },
    close: async () => {
      // These attempts name reservations of a fake engine; the real one would miss them.
      await h.prisma.$executeRawUnsafe(
        'TRUNCATE gateway_attempts, gateway_requests, supply_routing_decisions',
      );
      await h.app.close();
      await supplier.close();
    },
    attempts: (requestId) =>
      h.prisma.gatewayAttempt.findMany({
        where: { requestId: String(requestId) },
        orderBy: { sequence: 'asc' },
      }),
  };
  if (options.mode !== 'live') await h.app.get(SyntheticCatalogService).ensure();
  return supply;
}
