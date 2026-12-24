// (c) One account at the seller is one bundle, whatever MuxAI is told about it: two keys, two supplier
// records, another spelling, an import, a changed reference, an archived account that comes back. The
// fixture is the witness: what it bills beyond its bundle is money that MuxAI believed prepaid.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { writeCsv } from '../../../src/domains/supply/inventory/csv.ts';
import {
  confirmStop,
  connection,
  contracted,
  syntheticModel,
  type Contracted,
  type ContractedInput,
} from './contracted-world.ts';
import { World, type Customer } from './world.ts';

const BUNDLE = 600;
let w: World;
let customer: Customer;
let modelId: string;

beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterAll(() => w?.stop());
beforeEach(async () => {
  await w.retireAll();
  modelId = await syntheticModel(w);
});

const chat = () => w.chat(customer, { model: modelId });
/** An account at the seller with two keys. It bills whatever goes beyond its one bundle. */
async function sellerAccount() {
  const id = `one${randomUUID().slice(0, 8)}`;
  const [created] = await w.control.contracted.accounts({
    accounts: [
      {
        id,
        keys: 3,
        bundle: { unit: 'TOKENS_TOTAL', amount: BUNDLE },
        overflow: { enabled: true, pricePerUnitNanoUsd: '20' },
      },
    ],
  });
  const seen = async () =>
    (await w.control.contracted.state()).accounts.find((account) => account.id === id)!;
  return { keys: created!.apiKeys, seen };
}
const make = (extra: Partial<ContractedInput>) =>
  contracted(w, { customers: [customer], modelId, bundle: BUNDLE, activate: false, ...extra });
/** Everything an operator does to put it into service; the first refusal, or null. */
async function intoService({ accountId }: Contracted): Promise<string | null> {
  for (const res of [
    await confirmStop(w, accountId),
    await w.raw('POST', `/accounts/${accountId}/transition`, { to: 'ACTIVE', reason: 'ready' }),
    await w.raw('POST', `/accounts/${accountId}/routing`, { enabled: true }),
  ])
    if (res.statusCode >= 300) return res.body;
  return null;
}
/** Uses all that MuxAI believes to have, one after the other. */
async function useUp(): Promise<number> {
  for (let served = 0; served < 60; served += 1)
    if ((await chat()).statusCode !== 200) return served;
  throw new Error('no end');
}

it('is used to its end and never beyond when it is known once', async () => {
  const seller = await sellerAccount();
  const own = await make({ apiKey: seller.keys[0]! });
  expect(await intoService(own)).toBeNull();
  expect(await useUp()).toBeGreaterThan(2);
  expect((await seller.seen()).overflow.units).toBe(0);
});

describe('a second key of the same seller account', () => {
  const reference = () => `Org-${randomUUID().slice(0, 8)}`;
  it.each<[string, (ref: string) => string]>([
    ['the same reference', (ref) => ref],
    ['spaces around the reference', (ref) => `  ${ref}\u00a0`],
    ['the reference in other letters', (ref) => ref.toUpperCase()],
    ['a reference with an invisible character', (ref) => `${ref.slice(0, 5)}\u200b${ref.slice(5)}`],
    ['full-width letters', (ref) => ref.replace('Org', '\uff2f\uff52\uff47')],
  ])('under one supplier, with %s, adds no capacity', async (_name, spelled) => {
    const seller = await sellerAccount();
    const ref = reference();
    const first = await make({ apiKey: seller.keys[0]!, reference: ref });
    const { supplierId, agreementId, poolId } = first;
    const again = { supplierId, agreementId, poolId };
    expect(await intoService(first)).toBeNull();
    const second = await make({
      ...again,
      apiKey: seller.keys[1]!,
      reference: spelled(ref),
    }).catch((error: unknown) => String(error));
    if (typeof second === 'string') expect(second).toMatch(/REFERENCE_|409|400/);
    else await intoService(second);
    await useUp();
    expect((await seller.seen()).overflow.units, 'tokens the seller bills on top').toBe(0);
  });

  it('under a second record of the same supplier adds no capacity', async () => {
    const seller = await sellerAccount();
    const ref = reference();
    const poolId = await w.pool([customer.workspaceId]);
    const first = await make({ apiKey: seller.keys[0]!, reference: ref, poolId });
    expect(await intoService(first)).toBeNull();
    const second = await make({ apiKey: seller.keys[1]!, reference: ref, poolId }).catch(
      (error: unknown) => String(error),
    );
    if (typeof second !== 'string') await intoService(second);
    await useUp();
    expect((await seller.seen()).overflow.units, 'tokens the seller bills on top').toBe(0);
  });

  it.each([true, false])(
    'after the first account (used: %s) gave its reference away adds no capacity',
    async (used) => {
      const seller = await sellerAccount();
      const ref = reference();
      const first = await make({ apiKey: seller.keys[0]!, reference: ref });
      expect(await intoService(first)).toBeNull();
      if (used) expect((await chat()).statusCode).toBe(200);
      const moved = await w.raw('PATCH', `/accounts/${first.accountId}`, {
        supplierAccountReference: `${ref}-old`,
      });
      if (moved.statusCode < 300) {
        const { supplierId, agreementId, poolId } = first;
        const second = await make({
          supplierId,
          agreementId,
          poolId,
          apiKey: seller.keys[1]!,
          reference: ref,
        }).catch((error: unknown) => String(error));
        if (typeof second !== 'string') await intoService(second);
      }
      await useUp();
      expect((await seller.seen()).overflow.units, 'tokens the seller bills on top').toBe(0);
    },
  );

  it.each(['the same key', 'another key'])(
    'an archived account made again with %s does not get its bundle back',
    async (which) => {
      const seller = await sellerAccount();
      const ref = reference();
      const first = await make({ apiKey: seller.keys[0]!, reference: ref });
      expect(await intoService(first)).toBeNull();
      const used = await useUp();
      expect(used).toBeGreaterThan(2);
      const path = `/accounts/${first.accountId}`;
      await w.ok('POST', `${path}/routing`, { enabled: false });
      const gone = await w.raw('POST', `${path}/archive`, { reason: 'over' });
      expect(gone.statusCode, gone.body).toBeLessThan(300);
      const { supplierId, agreementId, poolId } = first;
      const second = await make({
        supplierId,
        agreementId,
        poolId,
        apiKey: seller.keys[which === 'the same key' ? 0 : 1]!,
        reference: ref,
      }).catch((error: unknown) => String(error));
      if (typeof second !== 'string') await intoService(second);
      await useUp();
      expect((await seller.seen()).overflow.units, 'tokens the seller bills on top').toBe(0);
    },
  );

  it('that two operators put into service at once serves through one account', async () => {
    const seller = await sellerAccount();
    const first = await make({ apiKey: seller.keys[0]! });
    const { supplierId, agreementId, poolId } = first;
    const second = await make({ supplierId, agreementId, poolId, apiKey: seller.keys[1]! });
    const ref = reference();
    const named = await Promise.all(
      [first, second].map(({ accountId }) =>
        w.raw('PATCH', `/accounts/${accountId}`, { supplierAccountReference: ref }),
      ),
    );
    const answers = named.map(
      (res) => res.json<{ error?: { code: string } }>().error?.code ?? 'OK',
    );
    expect(named.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    expect(answers.sort()).toEqual(['OK', 'REFERENCE_TAKEN']);
  });
});

it('an import takes one reference once, however it is written, in one file or in two', async () => {
  const supplierId = await w.supplierId();
  const agreementId = await w.agreement(supplierId);
  const providerId = await connection(w, agreementId, { mode: 'BUNDLE', modelId });
  const ref = `Org-${randomUUID().slice(0, 8)}`;
  const columns = [
    'supplierAccountReference',
    'displayName',
    'agreementId',
    'providerId',
    'supplyType',
  ];
  const load = (references: string[]) =>
    w.raw('POST', '/accounts/import', {
      csv: writeCsv([
        columns,
        ...references.map((own, i) => [
          own,
          `Imported ${i}`,
          agreementId,
          providerId,
          'SUBSCRIPTION_CAPACITY',
        ]),
      ]),
      dryRun: false,
    });
  await load([ref, ` ${ref} `, ref.toLowerCase()]);
  await load([ref.toUpperCase(), ref]);
  const accounts = await w.t.db.supplyAccount.findMany({ where: { agreementId } });
  expect(accounts.map((account) => account.supplierAccountReference)).toHaveLength(1);
});

it('a connection of a seller without its record under the agreement serves nothing', async () => {
  const seller = await sellerAccount();
  const own = await make({ apiKey: seller.keys[0]! });
  // Not possible through any route; a row that was written by hand or repaired can look like this.
  const {
    id: _id,
    name: _name,
    ...row
  } = await w.t.db.gatewayProvider.findUniqueOrThrow({
    where: { id: own.connectionId },
  });
  const { id: connectionId } = await w.t.db.gatewayProvider.create({
    data: {
      ...row,
      options: row.options as object,
      credentialHints: {},
      name: `Bare ${randomUUID()}`,
    },
  });
  await w.t.db.providerRoute.updateMany({
    where: { providerId: own.connectionId },
    data: { providerId: connectionId },
  });
  const { supplierId, agreementId, poolId } = own;
  const bare = await make({
    supplierId,
    agreementId,
    poolId,
    connectionId,
    apiKey: seller.keys[1]!,
  }).catch((error: unknown) => String(error));
  if (typeof bare === 'string') return;
  // Neither its overage nor its reference can be asked for, so it must not come into service.
  const { accountId } = bare;
  await w.raw('POST', `/accounts/${accountId}/transition`, { to: 'ACTIVE', reason: 'ready' });
  const on = await w.raw('POST', `/accounts/${accountId}/routing`, { enabled: true });
  await chat();
  expect({ served: (await seller.seen()).accepted, refused: on.statusCode >= 300 }).toEqual({
    served: 0,
    refused: true,
  });
});
