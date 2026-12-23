// Idempotent demo seed. Each step looks for what it would create before creating it, so a second
// run changes nothing. Append new steps (e.g. subscriptions) to STEPS; do not reorder.
// Timestamps are not backdated: the application clock cannot be overridden from here.
import type { INestApplicationContext } from '@nestjs/common';
import type { Env } from '@muxai/config';
import type { Principal, SessionPrincipal, WorkspaceRole } from '@muxai/contracts';
import { ENV } from '../../../common/tokens.ts';
import { billingAdapter } from './billing.adapter.ts';
import { CredentialStore } from './credentials.ts';
import {
  API_KEY_NAME,
  KEYED_WORKSPACES,
  OPERATOR,
  PAYMENTS,
  ROLES,
  TAX_BPS,
  TRAFFIC,
  WORKSPACES,
} from './data.ts';
import { gatewayAdapter } from './gateway.adapter.ts';
import { identityAdapter } from './identity.adapter.ts';

export interface SeedOptions {
  credentialsFile: string;
}

export interface SeedReport {
  workspaces: { id: string; availableUsd: string; reservedUsd: string }[];
  requests: { completed: number; refused: number; skipped: number };
  warnings: string[];
  reconciliationDifferences: number;
}

interface Context {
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
        if (result === 'completed') report.requests.completed += 1;
        else if (result === 'refused') report.requests.refused += 1;
        else report.requests.skipped += 1;
      }
    }
  },
};

const STEPS: readonly Step[] = [people, pricing, payments, apiKeys, traffic];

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
    report: { workspaces: [], requests: { completed: 0, refused: 0, skipped: 0 }, warnings: [], reconciliationDifferences: 0 },
  };

  for (const step of STEPS) {
    try {
      await step.run(context);
    } catch (error) {
      throw new Error(`demo seed step "${step.name}" failed: ${error instanceof Error ? error.message : typeof error}`, {
        cause: error,
      });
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

