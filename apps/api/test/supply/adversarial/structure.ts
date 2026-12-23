// The groups of one agreement, and the edits an operator can make to them.
import { randomUUID } from 'node:crypto';
import type { TestApp } from '../../identity/helpers.ts';
import { serveWith } from './same-key.ts';
import { supplierName, type AccountInput, type Customer, type World } from './world.ts';

/** An account in a subgroup; the limit that matters stands on the group above. */
export interface Nested {
  agreementId: string;
  poolId: string;
  top: string;
  sub: string;
  id: string;
  key: string;
}

/** How often the database had to end one of two transactions that waited for each other. */
export async function deadlocksOf(db: TestApp['db']): Promise<number> {
  // The numbers of a session reach the view when it is idle, at the latest after a second.
  await db.$queryRaw`SELECT 1 FROM pg_stat_force_next_flush()`;
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`;
  return row!.n;
}

/** `now`: the world exists only once the tests run. */
export function structure(now: () => { w: World; customer: Customer }) {
  const served = async () => (await now().w.chat(now().customer)).statusCode === 200;
  const group = async (agreementId: string, parentGroupId?: string): Promise<string> =>
    (await now().w.ok('POST', '/quota-groups', { agreementId, name: randomUUID(), parentGroupId }))
      .id;
  const parent = (id: string, parentGroupId: string | null) =>
    now().w.raw('PATCH', `/quota-groups/${id}`, { parentGroupId });
  const move = (id: string, quotaGroupId: string | null) =>
    now().w.raw('PATCH', `/accounts/${id}`, { quotaGroupId });

  /** `account`: more fields of the account. */
  async function nested(
    allowance: string,
    quota: AccountInput['quota'],
    account: object = {},
  ): Promise<Nested> {
    const { w, customer } = now();
    const agreementId = await w.agreement(await w.supplierId());
    const poolId = await w.pool([customer.workspaceId]);
    const top = await group(agreementId);
    const sub = await group(agreementId, top);
    await w.quota(top, { allowance }, 'QUOTA_GROUP');
    const secret = randomUUID().replaceAll('-', '');
    const id = await w.account({
      agreementId,
      poolId,
      quota,
      account: { quotaGroupId: sub, ...account },
      supplier: { secret },
    });
    return { agreementId, poolId, top, sub, id, key: `syn_${supplierName(id)}_${secret}` };
  }

  /** A new account without a key or a reference. */
  const bare = async ({ agreementId }: Nested, extra: object = {}): Promise<string> =>
    (
      await now().w.ok('POST', '/accounts', {
        displayName: `Taken over ${randomUUID()}`,
        agreementId,
        providerId: now().w.providerId,
        supplyType: 'SUBSCRIPTION_CAPACITY',
        ...extra,
      })
    ).id;
  const giveKey = (id: string, { key }: Nested) =>
    now().w.raw('PUT', `/accounts/${id}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey: key } },
      takeOver: { reason: 'the subscription was filed wrongly' },
    });

  /** The same supplier account under a new MuxAI account, with everything an operator may say. */
  async function takeOver(it: Nested): Promise<number> {
    const id = await bare(it);
    const given = await giveKey(id, it);
    await serveWith(now().w, id, it.poolId);
    return given.statusCode;
  }

  const archive = (id: string) =>
    now().w.ok('POST', `/accounts/${id}/archive`, { reason: 'filed wrongly' });

  return { served, group, parent, move, nested, bare, giveKey, takeOver, archive };
}
