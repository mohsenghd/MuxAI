// The billing harness plus supply economics, with a fake inventory.
import {
  emptyUsage,
  SUPPLY_CAPACITY_PORT,
  SUPPLY_CONNECTION_PORT,
  SUPPLY_COST_PORT,
  SUPPLY_DIRECTORY_PORT,
  SUPPLY_RELIABILITY_PORT,
  type AgreementView,
  type AuthorizeInput,
  type AvailabilityView,
  type CapacityScopes,
  type OverflowState,
  type RecordTermExpensesInput,
  type RouteAttempt,
  type SourceReliability,
  type SupplyAccountEconomicsDto,
  type SupplyAccountSummary,
  type SupplyCapacityPort,
  type SupplyCostPort,
  type SupplyDirectoryPort,
  type SupplyReliabilityPort,
  type TermExpenseLine,
  type UnitPrices,
} from '@muxai/contracts';
import { SupplyCapacityModule } from '../../../src/domains/supply/capacity/capacity.module.ts';
import { SupplyEconomicsModule } from '../../../src/domains/supply/economics/economics.module.ts';
import { ServiceFactsLookup } from '../../../src/domains/supply/economics/service-facts.ts';
import { ProcurementReconciliationService } from '../../../src/domains/supply/economics/procurement-reconciliation.service.ts';
import {
  attempt,
  authorizeInput,
  call,
  cents,
  fund,
  id,
  operator,
  providerUsage,
  startHarness,
  type Harness,
} from '../../billing/harness.ts';

export const DAY = 86_400_000;
export const BASE = '/api/admin/supply';

export interface SupplyHarness extends Harness {
  costs: SupplyCostPort;
  procurement: ProcurementReconciliationService;
  accounts: Map<string, SupplyAccountSummary>;
  /** Answers of the capacity engine; an account without one is unknown to it. */
  capacity: Map<string, AvailabilityView>;
  /** Its answer about authorized overflow; an account without one has none. */
  overflow: Map<string, OverflowState>;
  /** Open splits billing told the engine to close. */
  resolved: Parameters<SupplyCapacityPort['resolveOverflow']>[0][];
  /** What routing measured; an account without an entry was never attempted. */
  reliability: Map<string, SourceReliability>;
  /** What the real engine learns about an account. */
  scopes: Map<string, CapacityScopes>;
  /** Overrides of the approved default. */
  agreements: Map<string, Partial<AgreementView>>;
}

/** `realEngine`: VEGA's capacity engine instead of the double; it reads the accounts in `scopes`. */
export async function startSupplyHarness({ realEngine = false } = {}): Promise<SupplyHarness> {
  const scopes = new Map<string, CapacityScopes>();
  const accounts = new Map<string, SupplyAccountSummary>();
  const capacity = new Map<string, AvailabilityView>();
  const overflow = new Map<string, OverflowState>();
  const resolved: SupplyHarness['resolved'] = [];
  const reliability = new Map<string, SourceReliability>();
  const agreements = new Map<string, Partial<AgreementView>>();
  const engine: Partial<SupplyCapacityPort> = {
    availability: async (ids) =>
      new Map(ids.flatMap((key) => (capacity.has(key) ? [[key, capacity.get(key)!]] : []))),
    // Writes with the handle it is given, as the engine does: a failure takes both sides back.
    resolveOverflow: async (input, { transaction }) => {
      await (transaction as SupplyHarness['prisma']).supplyOverflowUsage.updateMany({
        where: { reservationId: input.reservationId },
        data: {
          cost: input.cost,
          resolvedAt: harness.fakes.now ?? new Date(),
          resolvedByUserId: input.operatorUserId,
          resolutionReason: input.reason,
        },
      });
      if (input.reason === 'the engine fails') throw new Error('no answer');
      resolved.push(input);
    },
    overflow: async (ids) => new Map([...overflow].filter(([key]) => ids.includes(key))),
  };
  const measured: SupplyReliabilityPort = { reliability: async () => reliability };
  const directory: Partial<SupplyDirectoryPort> = {
    capacityScopes: async (accountId) => scopes.get(accountId) ?? null,
    overageFacts: async (ids) =>
      new Map(
        ids.flatMap((key) => {
          const facts = scopes.get(key)?.overage;
          return facts ? [[key, facts] as const] : [];
        }),
      ),
    accountSummaries: async (ids) =>
      [...accounts.values()].filter((account) => !ids || ids.includes(account.id)),
    agreement: async (agreementId) => {
      const account = [...accounts.values()].find((a) => a.agreementId === agreementId);
      if (!account) return null;
      return {
        id: agreementId,
        supplierId: account.supplierId,
        status: 'APPROVED',
        validFrom: '2020-01-01T00:00:00.000Z',
        validTo: null,
        ...agreements.get(agreementId),
      } as AgreementView;
    },
  };
  const harness = await startHarness({
    modules: [...(realEngine ? [SupplyCapacityModule] : []), SupplyEconomicsModule],
    ports: [
      { provide: SUPPLY_DIRECTORY_PORT, useValue: directory },
      realEngine
        ? { provide: SUPPLY_CONNECTION_PORT, useValue: {} } // no supplier is asked
        : { provide: SUPPLY_CAPACITY_PORT, useValue: engine },
      { provide: SUPPLY_RELIABILITY_PORT, useValue: measured },
    ],
  });
  // The inventory is a fake, so its accounts are in no table. Real ones: service-facts.test.ts.
  const reachable = { activePool: true, degradedAllowed: true, connected: true, rated: true };
  const lookup: Pick<ServiceFactsLookup, 'of'> = {
    of: async (list) => new Map(list.map(({ id: key }) => [key, reachable])),
  };
  Object.assign(harness.app.get(ServiceFactsLookup), lookup);
  return Object.assign(harness, {
    costs: harness.app.get<SupplyCostPort>(SUPPLY_COST_PORT),
    procurement: harness.app.get(ProcurementReconciliationService),
    accounts,
    scopes,
    capacity,
    overflow,
    resolved,
    reliability,
    agreements,
  });
}

export function addAccount(
  h: SupplyHarness,
  over: Partial<SupplyAccountSummary> = {},
): SupplyAccountSummary {
  const account: SupplyAccountSummary = {
    id: id('acct'),
    displayName: 'Synthetic account',
    supplierId: 'supplier_1',
    supplierName: 'Synthetic supplier',
    agreementId: id('agr'),
    providerId: 'provider_1',
    planId: null,
    planName: null,
    state: 'ACTIVE',
    supplyType: 'SUBSCRIPTION_CAPACITY',
    dedicatedWorkspaceId: null,
    currentTermId: null,
    termStartsAt: null,
    termEndsAt: null,
    poolIds: [],
    quotaGroupIds: [],
    routingEnabled: true,
    archivedAt: null,
    ...over,
  };
  h.accounts.set(account.id, account);
  return account;
}

export const line = (
  kind: TermExpenseLine['kind'],
  originalAmount: string,
  over: Partial<TermExpenseLine> = {},
): TermExpenseLine => ({
  kind,
  originalAmount,
  currency: 'USD',
  rateToUsd: null,
  paidAt: '2020-01-01T00:00:00.000Z',
  recognition: 'STRAIGHT_LINE',
  idempotencyKey: id('key'),
  ...over,
});

export function termInput(
  account: SupplyAccountSummary,
  lines: TermExpenseLine[],
  days = 30,
  start = new Date('2026-01-01T00:00:00Z'),
): RecordTermExpensesInput {
  return {
    accountId: account.id,
    agreementId: account.agreementId,
    termId: id('term'),
    servicePeriodStart: start.toISOString(),
    servicePeriodEnd: new Date(start.getTime() + days * DAY).toISOString(),
    lines,
    recordedByUserId: 'operator',
  };
}

export const recordTerm = (h: SupplyHarness, input: RecordTermExpensesInput) =>
  h.prisma.$transaction((transaction) => h.costs.recordTermExpenses(input, { transaction }));

/** A term that cost $100 plus $20 of other costs. */
export async function term120(h: SupplyHarness, days = 30) {
  const account = addAccount(h);
  const input = termInput(
    account,
    [line('PURCHASE', '100'), line('PROCUREMENT_TAX', '12.5'), line('VERIFICATION', '7.5')],
    days,
  );
  await recordTerm(h, input);
  return { account, input, termId: input.termId };
}

export const uniform = (price: bigint): UnitPrices => ({
  input: price,
  cachedInput: price,
  cacheWrite: price,
  output: price,
});
/** $0.40 per 1M tokens at a customer price of $1. */
export const PLANNING = uniform(400_000_000n);

export const fixed = (accountId: string, over: Partial<RouteAttempt> = {}): RouteAttempt =>
  attempt({
    supplyAccountId: accountId,
    costBasis: 'FIXED_CAPACITY',
    landedUnitCosts: uniform(0n),
    planningUnitCosts: PLANNING,
    costRateId: 'rate_1',
    ...over,
  });

/** Settles one request of `usdCents` (10,000 output tokens each) and returns its record. */
export async function serveOn(
  h: Harness,
  request: {
    ws: string;
    model: string;
    usdCents: number;
    attempts: RouteAttempt[];
    known?: boolean;
    /** Who asks, and how it is paid. Default: a key of the workspace, from its wallet. */
    by?: Partial<AuthorizeInput>;
  },
) {
  const { ws, model, usdCents, attempts, known = true, by } = request;
  const auth = await h.billing.authorize(authorizeInput(ws, model, cents(usdCents), by));
  const usage = known ? providerUsage({ outputTokens: cents(usdCents) }) : emptyUsage('unknown');
  await h.billing.settle({
    reservationId: auth.reservationId,
    usage,
    outcome: 'completed',
    attempts: attempts.map((a) => (a.result === 'success' && known ? { ...a, usage } : a)),
  });
  return h.prisma.usageRecord.findUniqueOrThrow({
    where: { reservationId: auth.reservationId },
    include: { attempts: { orderBy: { position: 'asc' } } },
  });
}

export async function fundedWorkspace(h: Harness, usdCents: number): Promise<string> {
  const ws = id('ws');
  await fund(h, ws, usdCents);
  return ws;
}

/** GET below the supply API as an operator; fails on anything but 200. */
export async function read<T>(h: Harness, path: string): Promise<T> {
  const response = await call<T>(h, operator, 'GET', `${BASE}${path}`);
  if (response.status !== 200) throw new Error(`${path}: ${response.body}`);
  return response.data;
}

export const economicsOf = (h: Harness, accountId: string, query = '') =>
  read<SupplyAccountEconomicsDto>(h, `/accounts/${accountId}/economics${query}`);
