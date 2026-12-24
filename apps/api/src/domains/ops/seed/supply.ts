// Demo supply: capacity bought from the SYNTHETIC supplier, a local test fixture. Nothing here
// describes, or claims an integration with, a real supplier. Demo mode only (runSeed refuses
// anything else, and so does the synthetic catalog).
//
// Every write goes through the domain services. Each thing is looked up by name before it is
// created, so a second run adds no expense, term, credential or price; the reads go to the database
// directly. Only the supplier's in-memory account list is rewritten on every run.
import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import type { Env } from '@muxai/config';
import {
  createAgreementSchema,
  createQuotaDefinitionSchema,
  createQuotaGroupSchema,
  createSupplyConnectionSchema,
  createSupplierSchema,
  createSupplyAccountSchema,
  createSupplyCostRateSchema,
  createSupplyPlanSchema,
  createSupplyPoolSchema,
  createSupplyTermSchema,
  setConnectionModelsSchema,
  setPoolMemberSchema,
  setSupplyCredentialSchema,
  setWorkspaceProfileSchema,
  updateSupplyConnectionSchema,
  SUPPLY_DIRECTORY_PORT,
  type Principal,
  type SessionPrincipal,
  type SupplyDirectoryPort,
  type UnitPrices,
} from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ENV } from '../../../common/tokens.ts';
import { SyntheticCatalogService } from '../../gateway/synthetic-catalog.service.ts';
import { QuotaDefinitionsService } from '../../supply/capacity/quota-definitions.service.ts';
import { CostRatesService } from '../../supply/economics/cost-rates.service.ts';
import { AccountsService } from '../../supply/inventory/accounts.service.ts';
import { AgreementsService } from '../../supply/inventory/agreements.service.ts';
import { ConnectionsService } from '../../supply/inventory/connections.service.ts';
import { CredentialsService } from '../../supply/inventory/credentials.service.ts';
import { PoolsService } from '../../supply/inventory/pools.service.ts';
import { SuppliersService } from '../../supply/inventory/suppliers.service.ts';
import { TermsService } from '../../supply/inventory/terms.service.ts';
import {
  syntheticControlClient,
  type SyntheticAccountSpec,
  type SyntheticGroupSpec,
  type SyntheticWindow,
} from './synthetic-control.ts';

export const SUPPLY_NAMES = {
  supplier: 'Synthetic Supplier (local demo fixture, not real)',
  plan: 'Synthetic annual capacity (demo)',
  agreement: 'Synthetic demo agreement (local fixture)',
  sharedPool: 'Synthetic demo shared pool',
  dedicatedPool: 'Synthetic demo dedicated pool',
  quotaGroup: 'Synthetic demo shared quota group',
  bundleConnection: 'Synthetic bundle connection (local fixture, switched off)',
} as const;

/** The workspace whose capacity is reserved for it, with fallback to the shared pool. */
export const DEDICATED_WORKSPACE = 'ws_demo_reseller';

const GROUP_ID = 'demo-group';
const DAY_MS = 86_400_000;
const TERM_DAYS = 365;
const CONCURRENCY = 32;
/**
 * Planning rate in USD per 1M tokens, one rate for every token kind. The margin guard compares it
 * with every price of the model, so it must stay below the cached-input price less the target
 * margin (40% by default): 0.12 for the large model and 0.012 for the small one.
 */
const PLANNING_RATE: Record<string, string> = {
  'synthetic-chat-large': '0.10',
  'synthetic-chat-small': '0.01',
};

const hourlyRequests: SyntheticWindow = {
  key: 'requests_hourly',
  unit: 'REQUESTS',
  allowance: 100_000,
  kind: 'FIXED',
  sizeSeconds: 3_600,
};
const dailyTokens: SyntheticWindow = {
  key: 'tokens_daily',
  unit: 'TOKENS_TOTAL',
  allowance: 200_000_000,
  kind: 'ROLLING',
  sizeSeconds: 86_400,
};
const groupWindows: SyntheticWindow[] = [
  {
    key: 'group_requests_daily',
    unit: 'REQUESTS',
    allowance: 500_000,
    kind: 'FIXED',
    sizeSeconds: 86_400,
  },
];

interface DemoAccount {
  /** ID at the synthetic supplier. */
  supplierId: string;
  name: string;
  pool: 'sharedPool' | 'dedicatedPool';
  grouped: boolean;
  windows: SyntheticWindow[];
}

export const SUPPLY_ACCOUNTS: readonly DemoAccount[] = [
  {
    supplierId: 'demo-shared-1',
    name: 'Synthetic shared account 1',
    pool: 'sharedPool',
    grouped: false,
    windows: [hourlyRequests, dailyTokens],
  },
  {
    supplierId: 'demo-shared-2',
    name: 'Synthetic shared account 2',
    pool: 'sharedPool',
    grouped: true,
    windows: [hourlyRequests],
  },
  {
    supplierId: 'demo-shared-3',
    name: 'Synthetic shared account 3',
    pool: 'sharedPool',
    grouped: true,
    windows: [hourlyRequests],
  },
  {
    supplierId: 'demo-dedicated-1',
    name: 'Synthetic dedicated account 1',
    pool: 'dedicatedPool',
    grouped: false,
    windows: [hourlyRequests],
  },
];

export interface SupplySeedReport {
  status: 'ready' | 'skipped';
  accounts: number;
  detail: string;
}

export interface SupplySeedContext {
  app: INestApplicationContext;
  operator: () => SessionPrincipal;
  ensurePublicPrice: (operator: Principal, modelId: string, prices: UnitPrices) => Promise<void>;
}

const SETUP_STATES = new Set(['PENDING_SETUP', 'PENDING_VERIFICATION', 'READY']);

export async function seedSupply(context: SupplySeedContext): Promise<SupplySeedReport> {
  const { app } = context;
  const get = <T>(token: abstract new (...args: never[]) => T): T =>
    app.get(token, { strict: false });
  const env = app.get<Env>(ENV, { strict: false });
  const control = syntheticControlClient(
    env.SYNTHETIC_SUPPLIER_URL,
    env.SYNTHETIC_SUPPLIER_CONTROL_TOKEN,
  );
  const missing = await control.unavailable();
  if (missing) {
    // Without the supplier no account could be verified, so nothing of it is created.
    return {
      status: 'skipped',
      accounts: 0,
      detail: `synthetic supplier at ${env.SYNTHETIC_SUPPLIER_URL}: ${missing}`,
    };
  }

  const db = app.get(PrismaService, { strict: false }).client;
  // A database migrated before the supply tables existed: the rest of the demo data still counts.
  const [table] = await db.$queryRaw<{ present: boolean }[]>`
    SELECT to_regclass('suppliers') IS NOT NULL AS present`;
  if (!table?.present) {
    return {
      status: 'skipped',
      accounts: 0,
      detail: 'the database has no supply tables (migration not applied)',
    };
  }
  const operator = context.operator();
  const suppliers = get(SuppliersService);
  const agreements = get(AgreementsService);
  const accounts = get(AccountsService);
  const pools = get(PoolsService);

  const supplierId =
    (await db.supplier.findFirst({ where: { name: SUPPLY_NAMES.supplier } }))?.id ??
    (
      await suppliers.create(
        operator,
        createSupplierSchema.parse({
          name: SUPPLY_NAMES.supplier,
          billingCurrency: 'USD',
          notes:
            'Synthetic. A local test fixture used by demo mode; no real supplier exists behind it.',
        }),
      )
    ).id;

  const { providerId } = await get(SyntheticCatalogService).ensure({ supplierId });
  for (const model of SYNTHETIC_MODELS) {
    await context.ensurePublicPrice(operator, model.id, model.suggestedPrices);
  }

  const planId =
    (await db.supplyPlan.findFirst({ where: { supplierId, name: SUPPLY_NAMES.plan } }))?.id ??
    (
      await suppliers.createPlan(
        operator,
        createSupplyPlanSchema.parse({
          supplierId,
          name: SUPPLY_NAMES.plan,
          billingCycle: 'ANNUAL',
          currency: 'USD',
          listPrice: '240',
          notes: 'Synthetic plan for demo data.',
        }),
      )
    ).id;

  const agreementId = await approvedAgreement(supplierId);
  if (!agreementId) {
    return {
      status: 'skipped',
      accounts: 0,
      detail: 'the demo agreement is no longer approved (an operator changed it)',
    };
  }

  const quotaGroupId =
    (await db.supplyQuotaGroup.findFirst({ where: { agreementId, name: SUPPLY_NAMES.quotaGroup } }))
      ?.id ??
    (
      await pools.createQuotaGroup(
        operator,
        createQuotaGroupSchema.parse({ agreementId, name: SUPPLY_NAMES.quotaGroup }),
      )
    ).id;

  const poolIds = {
    sharedPool: await pool(SUPPLY_NAMES.sharedPool, { priority: 100 }),
    dedicatedPool: await pool(SUPPLY_NAMES.dedicatedPool, {
      priority: 100,
      dedicatedWorkspaceId: DEDICATED_WORKSPACE,
      authorizedWorkspaceIds: [DEDICATED_WORKSPACE],
    }),
  };
  // Only a workspace nobody has classified yet: an operator's choice stays.
  if (
    !(await db.supplyWorkspaceProfile.findUnique({ where: { workspaceId: DEDICATED_WORKSPACE } }))
  ) {
    await pools.setProfile(
      operator,
      DEDICATED_WORKSPACE,
      setWorkspaceProfileSchema.parse({
        segment: null,
        dataTags: [],
        dedicatedMode: 'DEDICATED_WITH_SHARED_FALLBACK',
      }),
    );
  }

  const ids = new Map<string, string>();
  const secrets = new Map<string, string>();
  for (const demo of SUPPLY_ACCOUNTS) {
    const found = await db.supplyAccount.findFirst({
      where: { agreementId, displayName: demo.name },
    });
    ids.set(
      demo.supplierId,
      found?.id ??
        (
          await accounts.create(
            operator,
            createSupplyAccountSchema.parse({
              displayName: demo.name,
              agreementId,
              providerId,
              supplyType: 'SUBSCRIPTION_CAPACITY',
              planId,
              maxConcurrency: CONCURRENCY,
              ...(demo.grouped ? { quotaGroupId } : {}),
              ...(demo.pool === 'dedicatedPool'
                ? { dedicatedWorkspaceId: DEDICATED_WORKSPACE }
                : {}),
              notes: 'Synthetic account of the local demo fixture.',
            }),
          )
        ).id,
    );
  }

  await registerWithSupplier();

  for (const demo of SUPPLY_ACCOUNTS) {
    await setUpAccount(demo, ids.get(demo.supplierId) as string);
  }
  await agreementLimit();
  await bundleConnection(agreementId);
  return {
    status: 'ready',
    accounts: ids.size,
    detail: 'synthetic accounts registered with the local fixture',
  };

  async function approvedAgreement(supplier: string): Promise<string | null> {
    const now = Date.now();
    let row = await db.supplierAgreement.findFirst({
      where: { supplierId: supplier, name: SUPPLY_NAMES.agreement },
    });
    let id = row?.id;
    if (!id) {
      id = (
        await agreements.create(
          operator,
          createAgreementSchema.parse({
            supplierId: supplier,
            name: SUPPLY_NAMES.agreement,
            validFrom: new Date(now - DAY_MS).toISOString(),
            validTo: new Date(now + (TERM_DAYS + 1) * DAY_MS).toISOString(),
            apiDistributionAllowed: true,
            studioUseAllowed: true,
            capacitySharing: 'UNRESTRICTED',
            customerScope: 'ANY',
            notes: 'Synthetic agreement with the local demo fixture. Not a real contract.',
          }),
        )
      ).id;
    }
    row = await db.supplierAgreement.findUniqueOrThrow({ where: { id } });
    if (row.status === 'DRAFT') {
      await agreements.submit(operator, id);
      row = await db.supplierAgreement.findUniqueOrThrow({ where: { id } });
    }
    if (row.status === 'PENDING_VERIFICATION') {
      await agreements.approve(operator, id, {
        version: row.version,
        documentRef: 'SYNTHETIC-DEMO-AGREEMENT',
        attestation:
          'Demo data: this agreement covers only the local synthetic supplier fixture. No real contract exists.',
      });
      return id;
    }
    return row.status === 'APPROVED' ? id : null;
  }

  async function pool(name: string, fields: Record<string, unknown>): Promise<string> {
    const found = await db.supplyPool.findFirst({ where: { name } });
    if (found) return found.id;
    const input = createSupplyPoolSchema.parse({
      name,
      description: 'Synthetic demo capacity.',
      ...fields,
    });
    return (await pools.create(operator, input)).id;
  }

  /** The stored credential is the truth; an account without one gets a new random secret. */
  async function registerWithSupplier(): Promise<void> {
    const directory = app.get<SupplyDirectoryPort>(SUPPLY_DIRECTORY_PORT, { strict: false });
    const specs: SyntheticAccountSpec[] = [];
    for (const demo of SUPPLY_ACCOUNTS) {
      const accountId = ids.get(demo.supplierId) as string;
      const row = await db.supplyAccount.findUniqueOrThrow({ where: { id: accountId } });
      let secret: string;
      if (row.credentialId) {
        const prefix = `syn_${demo.supplierId}_`;
        const stored = (await directory.credentialsOf(accountId)).apiKey ?? '';
        // Replaced by an operator with something else: theirs, left alone.
        if (!stored.startsWith(prefix)) continue;
        secret = stored.slice(prefix.length);
      } else {
        secret = randomBytes(24).toString('hex');
      }
      secrets.set(accountId, `syn_${demo.supplierId}_${secret}`);
      specs.push({
        id: demo.supplierId,
        secret,
        plan: 'synthetic-demo',
        ...(demo.grouped ? { groupId: GROUP_ID } : {}),
        windows: demo.windows,
        concurrency: CONCURRENCY,
      });
    }
    const groups: SyntheticGroupSpec[] = [{ id: GROUP_ID, windows: groupWindows }];
    await control.register(groups, specs);
  }

  async function setUpAccount(demo: DemoAccount, accountId: string): Promise<void> {
    const row = await db.supplyAccount.findUniqueOrThrow({ where: { id: accountId } });
    const apiKey = secrets.get(accountId);
    if (!row.credentialId && apiKey) {
      // The write-only route's own service: the value is encrypted and never read back by a screen.
      await get(CredentialsService).set(
        operator,
        accountId,
        setSupplyCredentialSchema.parse({ credential: { kind: 'API_KEY', fields: { apiKey } } }),
      );
    }

    let term = await db.supplyTerm.findFirst({
      where: { accountId },
      orderBy: { sequence: 'asc' },
    });
    if (!term) {
      const startsAt = new Date(Date.now() - 60_000);
      await get(TermsService).create(
        operator,
        accountId,
        createSupplyTermSchema.parse({
          startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + TERM_DAYS * DAY_MS).toISOString(),
          purchasedAt: startsAt.toISOString(),
          currency: 'USD',
          price: '240',
          reference: `SYNTHETIC-DEMO-${demo.supplierId}`,
          note: 'Synthetic purchase of the demo data. No money was paid to anyone.',
        }),
      );
      term = await db.supplyTerm.findFirstOrThrow({
        where: { accountId },
        orderBy: { sequence: 'asc' },
      });
    }

    // Before routing is enabled: an account without a quota definition must never serve.
    for (const window of demo.windows) await quota('ACCOUNT', accountId, window);
    if (demo.grouped)
      for (const window of groupWindows) await quota('QUOTA_GROUP', quotaGroupId, window);

    if (!(await db.supplyCostRate.findFirst({ where: { accountId, termId: term.id } }))) {
      await get(CostRatesService).create(
        operator,
        createSupplyCostRateSchema.parse({
          accountId,
          termId: term.id,
          allowance: '2000000000',
          allowanceUnit: 'TOKENS_TOTAL',
          targetUtilizationBps: 8_000,
          allModels: false,
          models: SYNTHETIC_MODELS.map((model) => {
            const rate = PLANNING_RATE[model.id] as string;
            return {
              modelId: model.id,
              unitCosts: { input: rate, cachedInput: rate, cacheWrite: rate, output: rate },
            };
          }),
          note: 'Synthetic planning rate for the demo data.',
        }),
      );
    }

    // Past set-up, the account's state and membership belong to the operator.
    let account = await accounts.get(accountId);
    if (!SETUP_STATES.has(account.state)) return;
    if (account.state !== 'READY') account = (await accounts.verify(operator, accountId)).account;
    if (account.state !== 'READY') {
      throw new Error(
        `${demo.name} could not be verified with the synthetic supplier (state ${account.state})`,
      );
    }
    const poolId = poolIds[demo.pool];
    if (
      !(await db.supplyPoolMember.findUnique({
        where: { poolId_accountId: { poolId, accountId } },
      }))
    ) {
      await pools.setMember(
        operator,
        poolId,
        accountId,
        setPoolMemberSchema.parse({ weight: 1, priority: 100, enabled: true }),
      );
    }
    if (!account.routingEnabled) account = await accounts.setRouting(operator, accountId, true);
    if (account.state === 'READY') {
      await accounts.transition(operator, accountId, { to: 'ACTIVE', reason: 'Demo data set up' });
    }
    await accounts.refreshQuota(operator, accountId);
  }

  async function quota(
    scope: 'ACCOUNT' | 'QUOTA_GROUP' | 'AGREEMENT',
    scopeId: string,
    window: SyntheticWindow,
  ): Promise<void> {
    const label = `Synthetic demo: ${window.key}`;
    if (await db.supplyQuotaDefinition.findFirst({ where: { scope, scopeId, label } })) return;
    await get(QuotaDefinitionsService).create(
      operator,
      createQuotaDefinitionSchema.parse({
        scope,
        scopeId,
        unit: window.unit,
        window: { kind: window.kind, seconds: window.sizeSeconds },
        allowance: String(window.allowance),
        label,
        // Only what the supplier reports has its name.
        supplierKey: scope === 'AGREEMENT' ? null : window.key,
      }),
    );
  }

  /**
   * One connection of the contracted path, on the fixture's prepaid-bundle mode. It is left as the
   * connections service creates it: switched off, without a credential or an account. Putting it
   * in service is an operator's work, through the same gates as any other.
   */
  async function bundleConnection(agreement: string): Promise<void> {
    // A database without the connections table: the rest of the demo data still counts.
    const [present] = await db.$queryRaw<{ present: boolean }[]>`
      SELECT to_regclass('supply_connections') IS NOT NULL AS present`;
    if (!present?.present) return;
    const connections = get(ConnectionsService);
    // The server takes the fixture's address from SYNTHETIC_SUPPLIER_URL; none may be given.
    const existing = await db.gatewayProvider.findFirst({
      where: { kind: 'contracted_supplier', name: SUPPLY_NAMES.bundleConnection },
    });
    if (existing) {
      // The fixture may listen on another port than at the last start: the region is chosen again.
      const origin = new URL(env.SYNTHETIC_SUPPLIER_URL).origin;
      const moved = !existing.baseUrl?.startsWith(`${origin}/`);
      const untouched =
        !existing.enabled &&
        (await db.supplyAccount.count({ where: { providerId: existing.id } })) === 0;
      if (moved && untouched) {
        await connections.update(
          operator,
          existing.id,
          updateSupplyConnectionSchema.parse({ region: 'local' }),
        );
      }
      return;
    }
    const made = await connections.create(
      operator,
      createSupplyConnectionSchema.parse({
        name: SUPPLY_NAMES.bundleConnection,
        agreementId: agreement,
        profileId: 'synthetic-contracted-bundle',
        profileVersion: 1,
        commercialMode: 'BUNDLE',
        accessMethod: 'PROGRAMMATIC_CREDENTIAL',
        region: 'local',
      }),
    );
    await connections.setModels(
      operator,
      made.id,
      setConnectionModelsSchema.parse({
        models: [
          {
            modelId: 'synthetic-chat-small',
            upstreamModel: 'synthetic-bundle-chat',
            enabled: false,
          },
        ],
      }),
    );
  }

  /** Our own ceiling on everything bought under the agreement; the supplier does not report it. */
  async function agreementLimit(): Promise<void> {
    await quota('AGREEMENT', agreementId as string, {
      key: 'agreement_requests_daily',
      unit: 'REQUESTS',
      allowance: 2_000_000,
      kind: 'FIXED',
      sizeSeconds: 86_400,
    });
  }
}
