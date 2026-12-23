// The billing harness plus supply economics, with a fake inventory.
import {
  SUPPLY_COST_PORT,
  SUPPLY_DIRECTORY_PORT,
  type RecordTermExpensesInput,
  type SupplyAccountSummary,
  type SupplyCostPort,
  type SupplyDirectoryPort,
  type TermExpenseLine,
} from '@muxai/contracts';
import { SupplyEconomicsModule } from '../../../src/domains/supply/economics/economics.module.ts';
import { ProcurementReconciliationService } from '../../../src/domains/supply/economics/procurement-reconciliation.service.ts';
import { id, startHarness, type Harness } from '../../billing/harness.ts';

export const DAY = 86_400_000;
export const BASE = '/api/admin/supply';

export interface SupplyHarness extends Harness {
  costs: SupplyCostPort;
  procurement: ProcurementReconciliationService;
  accounts: Map<string, SupplyAccountSummary>;
}

export async function startSupplyHarness(): Promise<SupplyHarness> {
  const accounts = new Map<string, SupplyAccountSummary>();
  const directory: Partial<SupplyDirectoryPort> = {
    accountSummaries: async (ids) =>
      [...accounts.values()].filter((account) => !ids || ids.includes(account.id)),
    agreement: async (agreementId) =>
      [...accounts.values()].some((account) => account.agreementId === agreementId)
        ? ({ id: agreementId } as Awaited<ReturnType<SupplyDirectoryPort['agreement']>>)
        : null,
  };
  const harness = await startHarness({
    modules: [SupplyEconomicsModule],
    ports: [{ provide: SUPPLY_DIRECTORY_PORT, useValue: directory }],
  });
  return Object.assign(harness, {
    costs: harness.app.get<SupplyCostPort>(SUPPLY_COST_PORT),
    procurement: harness.app.get(ProcurementReconciliationService),
    accounts,
  });
}

export function addAccount(h: SupplyHarness): SupplyAccountSummary {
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
    archivedAt: null,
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
  paidAt: '2026-01-01T00:00:00.000Z',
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
