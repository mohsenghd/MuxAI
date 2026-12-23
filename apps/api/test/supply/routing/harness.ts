// The real gateway, router, database, Redis and synthetic supplier (over HTTP), with in-memory
// fakes of the inventory, capacity and economics ports.
import { Global, Module } from '@nestjs/common';
import {
  SUPPLY_CAPACITY_PORT,
  SUPPLY_COST_PORT,
  SUPPLY_DIRECTORY_PORT,
  type AgreementView,
  type CapacityRefusalReason,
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
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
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
  broken = false;

  readonly port: Partial<SupplyDirectoryPort> = {
    sourcesFor: async ({ providerIds, workspaceId }) => {
      if (this.broken) throw new Error('inventory is down');
      return {
        workspace: this.workspace(workspaceId),
        sources: this.views
          .filter((view) => providerIds.includes(view.providerId))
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
    workspaceProfile: async (workspaceId) => this.workspace(workspaceId),
    accountSummaries: async (ids) =>
      this.views
        .filter((view) => !ids || ids.includes(view.accountId))
        .map((view) => ({ id: view.accountId, providerId: view.providerId }) as never),
    providerUsage: async () => {
      if (this.broken) throw new Error('inventory is down');
      return this.usage;
    },
    transition: async (accountId, to, cause) => {
      this.transitions.push({ accountId, to, cause });
      const view = this.views.find((v) => v.accountId === accountId);
      const from = view?.accountState ?? 'ACTIVE';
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
  /** The sweeper took the reservation before the dispatch. */
  sweeps = false;

  readonly port: Partial<SupplyCapacityPort> = {
    reserve: async (input) => {
      if (this.reserveFails) throw new Error('engine is down');
      this.reserves.push(input);
      const accountId = input.source.accountId ?? '';
      const reason = this.refuse.get(accountId);
      if (reason) return { ok: false, reason, limitedBy: { kind: 'none' }, resetsAt: null };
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
      this.settles.push(input);
      this.closings.get(input.reservationId)?.push('settle');
      return { state: 'SETTLED', usageSource: 'SUPPLIER_RESPONSE' as never, confidence: 'HIGH' };
    },
    release: async (id) => {
      if (this.dispatched.has(id)) throw new Error(`${id} released after its dispatch`);
      this.closings.get(id)?.push('release');
    },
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
  readonly port: Partial<SupplyCostPort> = { effectiveUnitCosts: async () => this.costs };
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
  strategy(poolId: string, strategy: string): Promise<void>;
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
  const ports = [
    { name: 'directory', provide: SUPPLY_DIRECTORY_PORT, useValue: directory.port },
    { name: 'capacity', provide: SUPPLY_CAPACITY_PORT, useValue: capacity.port },
    { name: 'cost', provide: SUPPLY_COST_PORT, useValue: cost.port },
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
    strategy: async (poolId, strategy) => {
      await h.prisma.supplyRoutingPolicy.create({
        data: {
          poolId,
          version: 1,
          strategy,
          status: 'ACTIVE',
          activePoolId: poolId,
          activatedAt: new Date(),
        },
      });
    },
    reset: async () => {
      await h.prisma.$executeRawUnsafe('TRUNCATE supply_incidents, supply_routing_policies');
      await h.resetRedis();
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
        broken: false,
      });
      Object.assign(capacity, {
        reserves: [],
        settles: [],
        holds: [],
        refuse: new Map(),
        reserveFails: false,
        sweeps: false,
      });
      capacity.closings.clear();
      capacity.dispatched.clear();
      cost.costs = new FakeCost().costs;
    },
    close: async () => {
      // These attempts name reservations of a fake engine; the real one would miss them.
      await h.prisma.$executeRawUnsafe('TRUNCATE gateway_attempts, gateway_requests');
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
