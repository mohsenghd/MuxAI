// The inventory through its real HTTP routes. The ports of the other supply areas are replaced on
// the services under test, so these suites depend on nobody else's progress.
import { randomUUID } from 'node:crypto';
import { afterAll, expect } from 'vitest';
import {
  usdDecimalToNano,
  type RecordTermExpensesInput,
  type SupplierAgreementDto,
  type SupplierDto,
  type SupplyAccountDto,
  type SupplyConnectionPort,
  type SupplyDirectoryPort,
  SUPPLY_DIRECTORY_PORT,
} from '@muxai/contracts';
import { AccountsService } from '../../../src/domains/supply/inventory/accounts.service.ts';
import { RenewalsService } from '../../../src/domains/supply/inventory/renewals.service.ts';
import { TermsService } from '../../../src/domains/supply/inventory/terms.service.ts';
import {
  createUser,
  login,
  startTestApp,
  type Actor,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';

// Every suite that uses this harness fails when three or more queries overlap on one connection,
// as with an `include` of several relations in a transaction. pg warns once per process, and each
// test file is a process.
const overlaps: string[] = [];
const onWarning = (warning: Error) => {
  if (warning.message.includes('already executing a query')) overlaps.push(warning.message);
};
process.on('warning', onWarning);
afterAll(() => {
  process.off('warning', onWarning);
  expect(overlaps, 'overlapping queries on one database connection').toEqual([]);
});

export const DAY = 86_400_000;
export const BASE = '/api/admin/supply';
type Method = Parameters<SessionClient['request']>[0];

export interface Refusal {
  code: string;
  message: string;
  details?: { reason?: { code: string }; [key: string]: unknown };
}

export interface Inventory {
  t: TestApp;
  readonly operator: SessionClient;
  /** Moves the clock and signs in again: sessions end with time, too. */
  advance: (ms: number) => Promise<void>;
  actor: Actor;
  directory: SupplyDirectoryPort;
  /** What the other areas answer; tests change it. */
  others: {
    held: number;
    validation: Awaited<ReturnType<SupplyConnectionPort['validate']>>;
    snapshots: unknown[];
    expenses: RecordTermExpensesInput[];
    failExpenses: boolean;
  };
  at: (ms: number) => string;
  ok: <T>(method: Method, path: string, body?: object) => Promise<T>;
  fails: (status: number, method: Method, path: string, body?: object) => Promise<Refusal>;
}

/**
 * `realCosts`: the economics area records the expenses instead of the fake. `singleConnection`: see
 * `test/single-connection.ts`; the capacity and economics areas are the real ones then.
 */
export async function startInventory({
  realCosts = false,
  singleConnection = false,
} = {}): Promise<Inventory> {
  const t = await startTestApp({ singleConnection });
  const actor = await createUser(t, { isPlatformOperator: true });
  let operator = await login(t, actor);
  const others: Inventory['others'] = {
    held: 0,
    validation: { ok: true },
    snapshots: [],
    expenses: [],
    failExpenses: false,
  };
  const fakeCapacity = {
    heldCount: () => Promise.resolve(others.held),
    availability: () => Promise.resolve(new Map()),
    recordSnapshot: (_id: string, report: unknown) => {
      others.snapshots.push(report);
      return Promise.resolve();
    },
  };
  Object.assign(t.app.get(AccountsService), {
    ...(singleConnection ? {} : { capacity: fakeCapacity }),
    connection: {
      checkConnection: () =>
        Promise.resolve({
          ...others.validation,
          status: others.validation.ok ? 'VERIFIED' : 'INVALID_SECRET',
          checkedAt: t.clock.now().toISOString(),
        }),
      fetchQuota: () => Promise.resolve({ supported: false, reason: 'no report' }),
      fetchBalance: () => Promise.resolve({ supported: false, reason: 'no report' }),
    },
  });
  const fakeCosts = {
    costs: {
      termLandedCosts: (ids: string[]) =>
        Promise.resolve(new Map(ids.map((id) => [id, usdDecimalToNano('30')]))),
      recordTermExpenses: (input: RecordTermExpensesInput) => {
        if (others.failExpenses) return Promise.reject(new Error('expenses unavailable'));
        others.expenses.push(input);
        return Promise.resolve({ expenseIds: [], landedCost: usdDecimalToNano('30') });
      },
    },
  };
  if (!realCosts && !singleConnection)
    for (const service of [AccountsService, TermsService, RenewalsService])
      Object.assign(t.app.get<object>(service), fakeCosts);
  const call = async (status: number[], method: Method, path: string, body?: object) => {
    const res = await operator.request(method, `${BASE}${path}`, body);
    expect(status, `${method} ${path}: ${res.body}`).toContain(res.statusCode);
    return res.json<{ data: unknown; error: Refusal }>();
  };
  return {
    t,
    get operator() {
      return operator;
    },
    advance: async (ms) => {
      t.clock.advance(ms);
      operator = await login(t, actor);
    },
    actor,
    directory: t.app.get<SupplyDirectoryPort>(SUPPLY_DIRECTORY_PORT),
    others,
    at: (ms) => new Date(t.clock.now().getTime() + ms).toISOString(),
    ok: async <T>(method: Method, path: string, body?: object) =>
      (await call([200, 201], method, path, body)).data as T,
    fails: async (status, method, path, body) => (await call([status], method, path, body)).error,
  };
}

/**
 * For a suite that moves the clock by weeks and runs the expiry job: every account that other files
 * left in the database would come due with it and be expired and announced one by one.
 */
export async function archiveLeftovers({ t }: Inventory): Promise<void> {
  await t.db.supplyAccount.updateMany({
    where: { archivedAt: null },
    data: { state: 'ARCHIVED', archivedAt: new Date(), routingEnabled: false },
  });
}

export const unique = (label: string) => `${label} ${randomUUID().slice(0, 8)}`;
export const apiKey = () => ({
  credential: { kind: 'API_KEY', fields: { apiKey: `syn_${randomUUID()}` } },
});

export const newSupplier = (i: Inventory) =>
  i.ok<SupplierDto>('POST', '/suppliers', { name: unique('Synthetic'), billingCurrency: 'EUR' });

export async function newAgreement(
  i: Inventory,
  extra: object = {},
  supplierId?: string,
): Promise<SupplierAgreementDto> {
  return i.ok('POST', '/agreements', {
    supplierId: supplierId ?? (await newSupplier(i)).id,
    name: unique('Agreement'),
    validFrom: i.at(-DAY),
    validTo: i.at(90 * DAY),
    apiDistributionAllowed: true,
    capacitySharing: 'UNRESTRICTED',
    customerScope: 'ANY',
    ...extra,
  });
}

export const approval = (version: number) => ({
  version,
  documentRef: 'DOC-2026-001',
  attestation: 'I read the signed contract and it covers this use.',
});

export async function approved(i: Inventory, extra: object = {}): Promise<SupplierAgreementDto> {
  const { id, version } = await newAgreement(i, extra);
  await i.ok('POST', `/agreements/${id}/submit`);
  return i.ok('POST', `/agreements/${id}/approve`, approval(version));
}

export const newAccount = (i: Inventory, agreementId: string, extra: object = {}) =>
  i.ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: unique('Account'),
    agreementId,
    providerId: `provider-${randomUUID()}`,
    supplyType: 'SUBSCRIPTION_CAPACITY',
    ...extra,
  });

export const term = (i: Inventory, from = -DAY, to = 29 * DAY) => ({
  startsAt: i.at(from),
  endsAt: i.at(to),
  purchasedAt: i.at(-DAY),
  currency: 'EUR',
  rateToUsd: '1.1',
  price: '25.50',
  procurementTax: '2.5',
});

/** Credential, term, verification and activation, all through the API. */
export async function activeAccount(
  i: Inventory,
  agreementId: string,
  extra: object = {},
): Promise<SupplyAccountDto> {
  const { id } = await newAccount(i, agreementId, extra);
  await i.ok('PUT', `/accounts/${id}/credential`, apiKey());
  await i.ok('POST', `/accounts/${id}/terms`, term(i));
  await i.ok('POST', `/accounts/${id}/verify`);
  return i.ok('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'ready to serve' });
}
