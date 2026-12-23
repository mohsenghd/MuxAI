// One supplier account behind several MuxAI accounts.
import { randomUUID } from 'node:crypto';
import type { SupplyAccountDto } from '@muxai/contracts';
import { at, supplierName, type AccountInput, type Customer, type World } from './world.ts';

/** An account whose key the test knows. */
export async function original(
  w: World,
  customer: Customer,
  quota: AccountInput['quota'] = [{ allowance: '100' }],
  supplier: AccountInput['supplier'] = {},
) {
  const secret = randomUUID().replaceAll('-', '');
  const supply = await w.supply(customer, 1, { quota, supplier: { ...supplier, secret } });
  const id = supply.accounts[0]!;
  return { ...supply, id, secret, key: `syn_${supplierName(id)}_${secret}` };
}
export type Original = Awaited<ReturnType<typeof original>>;

export type Way = 'set' | 'link' | 'replace';
export interface Attempt {
  /** `null`: refused at the door. */
  accountId: string | null;
  /** Of the key; `null`: it was accepted. */
  refusal: { status: number; code: string } | null;
}

const refusalOf = (res: { statusCode: number; json: () => unknown }): Attempt['refusal'] =>
  res.statusCode < 300
    ? null
    : {
        status: res.statusCode,
        code: (res.json() as { error: { code: string } }).error.code,
      };

/**
 * A second MuxAI account for the same supplier account, made as ready to serve as MuxAI allows:
 * refusals on the way are part of the answer, not a failure of the attack.
 */
export async function registerAgain(
  w: World,
  { id: firstId, poolId, key }: Original,
  agreementId: string,
  { account = {}, way = 'set' }: { account?: object; way?: Way } = {},
): Promise<Attempt> {
  const created = await w.raw('POST', '/accounts', {
    displayName: `Again ${randomUUID()}`,
    agreementId,
    providerId: w.providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
    ...account,
  });
  const atTheDoor = refusalOf(created);
  if (atTheDoor) return { accountId: null, refusal: atTheDoor };
  const { id } = created.json<{ data: SupplyAccountDto }>().data;
  const put = (apiKey: string) =>
    w.raw('PUT', `/accounts/${id}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey } },
    });
  if (way === 'replace') await put(`syn_nobody_${randomUUID().replaceAll('-', '')}`);
  const { credentialId } = await w.t.db.supplyAccount.findUniqueOrThrow({ where: { id: firstId } });
  const given =
    way === 'link'
      ? await w.raw('POST', `/accounts/${id}/credential/link`, { credentialId })
      : await put(key);
  await serveWith(w, id, poolId);
  return { accountId: id, refusal: refusalOf(given) };
}

/** Everything else an account needs to be chosen. */
export async function serveWith(w: World, id: string, poolId: string): Promise<void> {
  const term = await w.ok('POST', `/accounts/${id}/terms`, {
    startsAt: at(-1),
    endsAt: at(29),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '20',
  });
  await w.quota(id, { allowance: '100' });
  await w.ok('POST', '/cost-rates', {
    accountId: id,
    termId: term.id,
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
  });
  await w.raw('POST', `/accounts/${id}/verify`);
  const accountIds = [id];
  await w.raw('POST', '/accounts/bulk', { action: 'add_to_pool', accountIds, poolId });
  await w.raw('POST', '/accounts/bulk', {
    action: 'transition',
    accountIds,
    to: 'ACTIVE',
    reason: 'ready to serve',
  });
  await w.raw('POST', '/accounts/bulk', { action: 'enable_routing', accountIds });
}
