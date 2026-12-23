// Idempotent demo seed. Each step looks for what it would create before creating it, so a second
// run changes nothing. Append new steps (e.g. subscriptions) to STEPS; do not reorder.
// Timestamps are not backdated: the application clock cannot be overridden from here.
import type { INestApplicationContext } from '@nestjs/common';
import type { Env } from '@muxai/config';
import type { Principal, SessionPrincipal, WorkspaceRole } from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { ENV } from '../../../common/tokens.ts';
import { billingAdapter } from './billing.adapter.ts';
import { CredentialStore } from './credentials.ts';
import {
  API_KEY_NAME,
  BUDGETS,
  DEMO_PAYEE,
  DEMO_PLAN,
  DEMO_STARTER_PLAN,
  DEMO_SELLER,
  EMBEDDINGS,
  KEYED_WORKSPACES,
  OPERATOR,
  PAYMENTS,
  ROLES,
  SUBSCRIPTION,
  TAX_BPS,
  TRAFFIC,
  TRANSFER,
  WORKSPACES,
} from './data.ts';
import { gatewayAdapter } from './gateway.adapter.ts';
import { identityAdapter } from './identity.adapter.ts';
import { seedSupply, type SupplySeedReport } from './supply.ts';

export interface SeedOptions {
  credentialsFile: string;
}

export interface SeedReport {
  workspaces: { id: string; availableUsd: string; reservedUsd: string }[];
  requests: { completed: number; refused: number; skipped: number };
  warnings: string[];
  reconciliationDifferences: number;
  supply: SupplySeedReport;
}

interface Context {
  app: INestApplicationContext;
  identity: ReturnType<typeof identityAdapter>;
  billing: ReturnType<typeof billingAdapter>;
  gateway: ReturnType<typeof gatewayAdapter>;
  store: CredentialStore;
  operator: () => SessionPrincipal;
  member: (workspaceId: string, key: 'admin' | 'member') => SessionPrincipal;
  users: Map<string, string>;
  report: SeedReport;
}

interface Step {
  name: string;
  run(context: Context): Promise<void>;
}

function session(userId: string, workspaceId: string, role: WorkspaceRole, extra: Partial<SessionPrincipal> = {}): SessionPrincipal {
  return {
    kind: 'session',
    userId,
    sessionId: 'demo-seed',
    workspaceId,
    role,
    isPlatformOperator: false,
    workspaceIsReseller: false,
    ...extra,
  };
}

const people: Step = {
  name: 'users and workspaces',
  async run({ identity, store, users, report }) {
    const accounts = [
      { ...OPERATOR, role: 'OPERATOR' as const, workspaceId: null },
      ...WORKSPACES.flatMap((w) => ROLES.map((r) => ({ ...w[r.key], role: r.role, workspaceId: w.id }))),
    ];
    const known = new Set(Object.keys(store.data.users));
    for (const account of accounts) store.passwordFor(account.email, account.role, account.workspaceId);
    store.save(); // before any account exists, so an interrupted run cannot lose a password

    for (const account of accounts) {
      const password = store.data.users[account.email]?.password;
      // A stored null means a previous run already found the password to be unknown.
      const user = await identity.ensureUser({
        email: account.email,
        name: account.name,
        password: password ?? '',
        operator: account.role === 'OPERATOR',
      });
      users.set(account.email, user.id);
      const entry = store.data.users[account.email];
      if (entry && !user.passwordMatches && !known.has(account.email)) entry.password = null;
      if (entry?.password === null) {
        report.warnings.push(`${account.email} existed before the credentials file; its password is unknown`);
      }
    }
    store.save();

    for (const workspace of WORKSPACES) {
      await identity.ensureWorkspace(workspace.id, workspace.name);
      for (const role of ROLES) {
        const userId = users.get(workspace[role.key].email);
        if (userId) await identity.ensureMembership(workspace.id, userId, role.role);
      }
    }
    for (const workspace of WORKSPACES) if (workspace.isReseller) await identity.setReseller(workspace.id);
    for (const workspace of WORKSPACES) {
      if (workspace.customerOf) await identity.linkCustomer(workspace.customerOf, workspace.id);
    }
  },
};

const pricing: Step = {
  name: 'tax and public prices',
  async run({ billing, gateway, operator }) {
    await gateway.ensureCatalog();
    await billing.setInitialTax(operator(), TAX_BPS);
    for (const model of gateway.models) {
      await billing.ensurePublicPrice(operator(), model.id, model.suggestedPrices);
    }
  },
};

const payments: Step = {
  name: 'payments',
  async run({ billing, operator, member }) {
    for (const spec of PAYMENTS) {
      const admin = member(spec.workspaceId, 'admin');
      const existing = await billing.listPayments(admin);
      let payment =
        existing.find((p) => p.bankReference === spec.bankReference) ??
        // Left behind by a run that stopped between "create" and "submit".
        existing.find((p) => p.status === 'REQUESTED' && p.amountToman === spec.amountToman);
      payment ??= await billing.createPayment(admin, spec.amountToman);
      if (payment.status === 'REQUESTED') {
        payment = await billing.submitPayment(admin, payment.id, spec.bankReference);
      }
      // Anything already decided (also by a human operator) is left as it is.
      if (payment.status !== 'SUBMITTED') continue;
      if (spec.outcome === 'approved') await billing.approvePayment(operator(), payment.id);
      if (spec.outcome === 'rejected') {
        await billing.rejectPayment(operator(), payment.id, spec.rejectionReason ?? 'Demo rejection');
      }
    }
  },
};

const apiKeys: Step = {
  name: 'API keys',
  async run({ identity, store, member }) {
    for (const workspaceId of KEYED_WORKSPACES) {
      const admin = member(workspaceId, 'admin');
      const active = (await identity.listApiKeys(workspaceId)).filter(
        (key) => key.name === API_KEY_NAME && key.status === 'ACTIVE',
      );
      const stored = store.data.apiKeys[workspaceId];
      if (stored && active.some((key) => key.id === stored.apiKeyId)) continue;
      // The secret is shown only at creation. A seed key whose secret is lost is replaced.
      for (const key of active) await identity.revokeApiKey(admin, key.id);
      store.data.apiKeys[workspaceId] = await identity.createApiKey(admin, API_KEY_NAME);
      store.save();
    }
  },
};

const PROMPTS = [
  'Summarize the weekly sales report in three bullet points.',
  'Draft a polite reply to a customer asking for an invoice copy.',
  'Explain the difference between a cache and a database to a new colleague.',
  'Suggest five subject lines for a product update e-mail.',
  'Translate "your payment was received" into Persian.',
  'List the steps to rotate an API key safely.',
];

const traffic: Step = {
  name: 'usage history',
  async run({ billing, gateway, store, member, report }) {
    const models = gateway.chatModelIds;
    for (const plan of TRAFFIC) {
      const admin = member(plan.workspaceId, 'admin');
      const used = await billing.usedRequestIds(admin);
      const apiKeyId = store.data.apiKeys[plan.workspaceId]?.apiKeyId;
      const actors: Principal[] = [admin, member(plan.workspaceId, 'member')];
      if (apiKeyId) {
        actors.push({ kind: 'api_key', apiKeyId, workspaceId: plan.workspaceId, ownerUserId: null });
      }
      for (let index = 0; index < plan.requests; index += 1) {
        const requestId = `demo-seed-${plan.workspaceId}-${index + 1}`;
        const principal = actors[index % actors.length] as Principal;
        const result = used.has(requestId)
          ? 'already-used'
          : await gateway.chat({
              principal,
              requestId,
              modelId: models[index % models.length] as string,
              prompt: `${PROMPTS[index % PROMPTS.length]} [[demo:tokens=${120 + (index % 5) * 50}]]`,
              surface: index % 4 === 0 ? 'studio_playground' : 'studio_chat',
            });
        count(report, result);
      }
    }
  },
};

function count(report: SeedReport, result: 'completed' | 'refused' | 'already-used'): void {
  if (result === 'completed') report.requests.completed += 1;
  else if (result === 'refused') report.requests.refused += 1;
  else report.requests.skipped += 1;
}

// Before the subscription, so its invoice already names a seller and a payee.
const invoiceDetails: Step = {
  name: 'invoice seller and payee',
  async run({ billing, operator }) {
    await billing.setInitialParties(operator(), DEMO_SELLER, DEMO_PAYEE);
  },
};

const subscription: Step = {
  name: 'subscription and seats',
  async run({ billing, gateway, operator, member, report }) {
    const { workspaceId, bankReference } = SUBSCRIPTION;
    const admin = member(workspaceId, 'admin');
    const seated = member(workspaceId, 'member');
    const plan = await billing.ensurePlan(operator(), DEMO_PLAN);
    await billing.ensurePlan(operator(), DEMO_STARTER_PLAN);
    const find = async () => (await billing.listSubscriptions(admin)).find((s) => s.plan.id === plan.id);

    let current = await find();
    if (!current) {
      if (!plan.active) return; // archived by an operator
      await billing.checkout(admin, plan.id);
      current = await find();
    }
    if (current?.status === 'PENDING_PAYMENT' && current.openPaymentId) {
      const openId = current.openPaymentId;
      let payment = (await billing.listPayments(admin)).find((p) => p.id === openId);
      if (payment?.status === 'REQUESTED') {
        payment = await billing.submitPayment(admin, payment.id, bankReference);
      }
      if (payment?.status === 'SUBMITTED') await billing.approvePayment(operator(), payment.id);
      current = await find();
    }
    if (current?.status !== 'ACTIVE') return;

    // Only into a subscription nobody has arranged yet.
    const [first] = current.seats;
    if (first && current.seats.every((seat) => !seat.user)) {
      current = await billing.assignSeat(admin, current.id, first.id, seated.userId);
    }
    if (!current.seats.some((seat) => seat.user?.id === seated.userId)) return;

    const used = await billing.usedRequestIds(admin);
    for (let index = 0; index < SUBSCRIPTION.requests; index += 1) {
      const requestId = `demo-seed-sub-${index + 1}`;
      count(
        report,
        used.has(requestId)
          ? 'already-used'
          : await gateway.chat({
              principal: seated,
              requestId,
              modelId: gateway.chatModelIds[0] as string,
              prompt: `${PROMPTS[index % PROMPTS.length]} [[demo:tokens=200]]`,
              surface: 'studio_chat',
              funding: 'subscription',
            }),
      );
    }
  },
};

const budgets: Step = {
  name: 'budgets and spending limits',
  async run({ billing, identity, store, member }) {
    const { workspaceId } = BUDGETS;
    const admin = member(workspaceId, 'admin');
    const { userId } = member(workspaceId, 'member');
    const current = await billing.listBudgets(admin);
    // Each cap only while there is none, so a changed cap stays as the admin set it.
    if (!current.workspace) {
      await billing.setMonthlyBudget(admin, { scope: 'WORKSPACE' }, BUDGETS.workspaceMonthlyUsd);
    }
    if (!current.members.some((budget) => budget.scopeId === userId)) {
      await billing.setMonthlyBudget(admin, { scope: 'MEMBER', userId }, BUDGETS.memberMonthlyUsd);
    }
    const apiKeyId = store.data.apiKeys[workspaceId]?.apiKeyId;
    const key = (await identity.listApiKeys(workspaceId)).find((k) => k.id === apiKeyId);
    if (key?.status === 'ACTIVE' && key.spendingLimit === null) {
      await identity.setApiKeySpendingLimit(admin, key.id, BUDGETS.apiKeyLimitUsd);
    }
  },
};

const resellerTransfer: Step = {
  name: 'reseller credit transfer',
  async run({ billing, member }) {
    const admin = member(TRANSFER.resellerId, 'admin');
    const done = (await billing.listTransfers(admin)).some((t) => t.customerWorkspaceId === TRANSFER.customerId);
    if (done) return;
    await billing.transfer(admin, {
      customerWorkspaceId: TRANSFER.customerId,
      amount: TRANSFER.amountUsd,
      note: TRANSFER.note,
      idempotencyKey: TRANSFER.idempotencyKey,
    });
  },
};

const embeddings: Step = {
  name: 'embedding requests',
  async run({ billing, gateway, member, report }) {
    const admin = member(EMBEDDINGS.workspaceId, 'admin');
    const used = await billing.usedRequestIds(admin);
    for (const [index, text] of EMBEDDINGS.inputs.entries()) {
      const requestId = `demo-seed-embed-${index + 1}`;
      count(report, used.has(requestId) ? 'already-used' : await gateway.embed({ principal: admin, requestId, text }));
    }
  },
};

// Capacity bought from the synthetic supplier (a local fixture). Skipped, with the reason in the
// report, when the supplier is not running.
const supply: Step = {
  name: 'synthetic supply',
  async run({ app, billing, operator, report }) {
    report.supply = await seedSupply({
      app,
      operator,
      ensurePublicPrice: (principal, modelId, prices) =>
        billing.ensurePublicPrice(principal as SessionPrincipal, modelId, prices),
    });
  },
};

const STEPS: readonly Step[] = [
  people,
  pricing,
  payments,
  apiKeys,
  traffic,
  invoiceDetails,
  subscription,
  budgets,
  resellerTransfer,
  embeddings,
  supply,
];

/**
 * API key secrets belong to one database. A file that names a key this database has never had is
 * another installation's file; writing to it would destroy that installation's secrets. Checked
 * before the first step, so a refusal changes neither the database nor the file.
 */
async function assertOwnCredentials({ identity, store }: Context, file: string): Promise<void> {
  for (const [workspaceId, { apiKeyId }] of Object.entries(store.data.apiKeys)) {
    const keys = await identity.listApiKeys(workspaceId);
    if (keys.some((key) => key.id === apiKeyId)) continue;
    throw new Error(
      `demo seed refused: ${file} holds API keys that do not exist in this database ` +
        '(it belongs to another database, or this one was recreated). ' +
        'Nothing was changed. Move that file aside, or set MUXAI_AGENT to use a separate one.',
    );
  }
}

export async function runSeed(app: INestApplicationContext, options: SeedOptions): Promise<SeedReport> {
  const env = app.get<Env>(ENV, { strict: false });
  if (env.MUXAI_MODE !== 'demo') throw new Error('The demo seed runs only with MUXAI_MODE=demo.');

  const users = new Map<string, string>();
  const idOf = (email: string): string => {
    const id = users.get(email);
    if (!id) throw new Error(`demo user ${email} was not created`);
    return id;
  };
  const context: Context = {
    app,
    identity: identityAdapter(app),
    billing: billingAdapter(app),
    gateway: gatewayAdapter(app),
    store: new CredentialStore(options.credentialsFile),
    operator: () => session(idOf(OPERATOR.email), '', 'MEMBER', { isPlatformOperator: true }),
    member: (workspaceId, key) => {
      const workspace = WORKSPACES.find((w) => w.id === workspaceId);
      if (!workspace) throw new Error(`unknown demo workspace ${workspaceId}`);
      return session(idOf(workspace[key].email), workspaceId, key === 'admin' ? 'ADMIN' : 'MEMBER', {
        workspaceIsReseller: workspace.isReseller ?? false,
      });
    },
    users,
    report: { workspaces: [], requests: { completed: 0, refused: 0, skipped: 0 }, warnings: [], reconciliationDifferences: 0,
      supply: { status: 'skipped', accounts: 0, detail: 'not run' },
    },
  };

  await assertOwnCredentials(context, options.credentialsFile);

  for (const step of STEPS) {
    try {
      await step.run(context);
    } catch (error) {
      throw new Error(`demo seed step "${step.name}" failed: ${describeError(error)}`, { cause: error });
    }
  }

  for (const workspace of WORKSPACES) {
    const wallet = await context.billing.wallet(context.member(workspace.id, 'admin'));
    context.report.workspaces.push({ id: workspace.id, availableUsd: wallet.available, reservedUsd: wallet.reserved });
  }
  const differences = await context.billing.reconcile();
  context.report.reconciliationDifferences = differences.length;
  return context.report;
}

