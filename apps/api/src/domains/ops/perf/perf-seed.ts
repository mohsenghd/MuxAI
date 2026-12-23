// Synthetic dataset of acceptance test L: many funded workspaces with one API key each, created
// through the same domain services as the demo seed. Only for private test databases.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { INestApplicationContext } from '@nestjs/common';
import type { Env } from '@muxai/config';
import type { SessionPrincipal, WorkspaceRole } from '@muxai/contracts';
import { ENV } from '../../../common/tokens.ts';
import { billingAdapter } from '../seed/billing.adapter.ts';
import { gatewayAdapter } from '../seed/gateway.adapter.ts';
import { identityAdapter } from '../seed/identity.adapter.ts';

export interface PerfWorkspace {
  id: string;
  adminEmail: string;
  apiKey: { apiKeyId: string; secret: string };
}

export interface PerfDataset {
  note: string;
  /** Shared by every synthetic admin; generated on this machine. */
  password: string;
  workspaces: PerfWorkspace[];
}

/** 3,000,000 TOMAN is 10 USD of credit at the default rate. */
const TOP_UP_TOMAN = '3000000';
const OPERATOR = 'operator@perf.muxai.test';

export function assertPerfTarget(env: Pick<Env, 'MUXAI_MODE' | 'DATABASE_URL'>): void {
  if (env.MUXAI_MODE !== 'demo') throw new Error('The performance dataset needs MUXAI_MODE=demo.');
  if (!new URL(env.DATABASE_URL).pathname.startsWith('/muxai_test_')) {
    throw new Error('The performance dataset is only written to a muxai_test_* database.');
  }
}

function session(userId: string, workspaceId: string, role: WorkspaceRole, operator = false): SessionPrincipal {
  return {
    kind: 'session',
    userId,
    sessionId: 'perf-seed',
    workspaceId,
    role,
    isPlatformOperator: operator,
    workspaceIsReseller: false,
  };
}

/** Idempotent: existing payments and usable keys are kept, so a second run only fills gaps. */
export async function runPerfSeed(app: INestApplicationContext, count: number, file: string): Promise<PerfDataset> {
  assertPerfTarget(app.get<Env>(ENV, { strict: false }));
  const identity = identityAdapter(app);
  const billing = billingAdapter(app);
  const gateway = gatewayAdapter(app);

  const dataset: PerfDataset = existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as PerfDataset)
    : { note: 'Synthetic load-test accounts of a local test database.', password: randomBytes(18).toString('base64url'), workspaces: [] };

  const operatorUser = await identity.ensureUser({
    email: OPERATOR,
    name: 'Perf Operator',
    password: dataset.password,
    operator: true,
  });
  const operator = session(operatorUser.id, '', 'MEMBER', true);
  await gateway.ensureCatalog();
  for (const model of gateway.models) await billing.ensurePublicPrice(operator, model.id, model.suggestedPrices);

  const workspaces: PerfWorkspace[] = [];
  for (let index = 1; index <= count; index += 1) {
    const number = String(index).padStart(3, '0');
    const id = `ws_perf_${number}`;
    const adminEmail = `admin@p${number}.perf.muxai.test`;
    const user = await identity.ensureUser({ email: adminEmail, name: `Perf Admin ${number}`, password: dataset.password });
    await identity.ensureWorkspace(id, `Perf workspace ${number}`);
    await identity.ensureMembership(id, user.id, 'ADMIN');
    const admin = session(user.id, id, 'ADMIN');

    const reference = `PERF${number}0001`;
    const existing = (await billing.listPayments(admin)).find((p) => p.bankReference === reference);
    let payment = existing ?? (await billing.createPayment(admin, TOP_UP_TOMAN));
    if (payment.status === 'REQUESTED') payment = await billing.submitPayment(admin, payment.id, reference);
    if (payment.status === 'SUBMITTED') await billing.approvePayment(operator, payment.id);

    const stored = dataset.workspaces.find((w) => w.id === id)?.apiKey;
    const usable = stored && (await identity.listApiKeys(id)).some((k) => k.id === stored.apiKeyId && k.status === 'ACTIVE');
    workspaces.push({ id, adminEmail, apiKey: usable ? stored : await identity.createApiKey(admin, 'Perf key') });
  }

  dataset.workspaces = workspaces;
  writeFileSync(file, `${JSON.stringify(dataset, null, 2)}\n`, { mode: 0o600 });
  return dataset;
}
