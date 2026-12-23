// Edits of the group structure at the same moment as a take-over, a request or each other: the
// order of the locks, and what an edit decided from links that another one changes meanwhile.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import type { SupplyImportResultDto } from '@muxai/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Gate } from './overlap.ts';
import { serveWith } from './same-key.ts';
import { deadlocksOf, structure } from './structure.ts';
import { at, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let gate: Gate;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
  gate = await Gate.open(w.t.env.DATABASE_URL);
});
afterEach(async () => {
  await w.control.faults({});
  await w.retireAll();
});
afterAll(async () => {
  await gate.close();
  await w.stop();
});
const { served, group, parent, move, nested, bare, giveKey, archive } = structure(() => ({
  w,
  customer,
}));

const deadlocks = () => deadlocksOf(w.t.db);
const refusal = (res: { json: () => unknown }) =>
  (res.json() as { error?: { details?: { reason?: { code: string } } } }).error?.details?.reason
    ?.code ?? null;
/** The groups that bind an account now. */
async function above(accountId: string): Promise<string[]> {
  const rows = await w.t.db.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE above (id) AS (
      SELECT quota_group_id FROM supply_accounts WHERE id = ${accountId}
      UNION
      SELECT g.parent_group_id FROM supply_quota_groups g JOIN above USING (id))
    SELECT id FROM above WHERE id IS NOT NULL`;
  return rows.map(({ id }) => id);
}

describe('the group of the new account leaves the limit during the take-over', () => {
  it.each(['key', 'reference'])('of the %s: a limit used since then still binds', async (what) => {
    const supplierAccountReference = `acct-${randomUUID()}`;
    const it = await nested('2', [], { supplierAccountReference });
    const own = await group(it.agreementId, it.top);
    const next = await bare(it, { quotaGroupId: own });
    await w.ok('PATCH', `/accounts/${it.id}`, { supplierAccountReference: null });
    await archive(it.id);
    // Another account of the same family uses up what they share.
    await w.account({
      agreementId: it.agreementId,
      poolId: it.poolId,
      quota: [],
      account: { quotaGroupId: it.top },
    });
    const { answers } = await gate.overlap(
      ['supply_capacity_scope_states', 'INSERT', `NEW.scope_id = '${it.id}'`],
      () =>
        what === 'key'
          ? giveKey(next, it)
          : w.raw('PATCH', `/accounts/${next}`, { supplierAccountReference }),
      async () => {
        const left = await parent(own, null);
        return { left: left.statusCode, used: [await served(), await served(), await served()] };
      },
    );
    const [given, { left, used }] = answers;
    expect([200, 409]).toContain(given.statusCode);
    expect(used).toEqual([true, true, false]);
    // One after the other, either the take-over is refused or the group cannot leave.
    const outside = !(await above(next)).includes(it.top);
    if (what === 'key') await serveWith(w, next, it.poolId);
    const escaped = given.statusCode === 200 && outside;
    // Without the key the new account serves nobody yet.
    expect({ escaped, served: await served() }, `left ${left}`).toEqual({
      escaped: false,
      served: false,
    });
  });
});

it('an edit with a new group and a former reference meets a request of that account', async () => {
  const former = `former-${randomUUID()}`;
  const it = await nested('1000', [], { supplierAccountReference: former });
  const own = `own-${randomUUID()}`;
  const [from, to] = [await group(it.agreementId, it.top), await group(it.agreementId, it.top)];
  await w.ok('PATCH', `/accounts/${it.id}`, { supplierAccountReference: null });
  await archive(it.id);
  const live = await w.account({
    agreementId: it.agreementId,
    poolId: it.poolId,
    quota: [],
    account: { quotaGroupId: from, supplierAccountReference: own },
  });
  const before = await deadlocks();
  const { waited, answers } = await gate.overlap(
    // After the counters of the former account and before those of the edited one.
    ['supply_account_identities', 'INSERT', `NEW.kind = 'REFERENCE' AND NEW.value = '${own}'`],
    () =>
      w.raw('PATCH', `/accounts/${live}`, { supplierAccountReference: former, quotaGroupId: to }),
    () => w.chat(customer),
  );
  expect(waited).toBe(true);
  const [edit, chat] = answers.map(({ statusCode }) => statusCode);
  // The request, a paying one, is served; the edit is done or can be repeated.
  expect([200, 409]).toContain(edit);
  expect({ chat, deadlocks: (await deadlocks()) - before }).toEqual({ chat: 200, deadlocks: 0 });
  await w.expectClosedBooks(customer, [live]);
});

it('a held account keeps its group in place, whatever the other accounts of the group are', async () => {
  const it = await nested('100', []);
  const others = [
    await bare(it, { quotaGroupId: it.sub }),
    await bare(it, { quotaGroupId: it.sub }),
  ];
  const seen: (string | null)[] = [];
  for (const id of [it.id, ...others]) {
    const { id: holdId } = await w.ok('POST', '/holds', {
      scope: 'ACCOUNT',
      scopeId: id,
      detail: 'they called',
    });
    const res = await parent(it.sub, null);
    seen.push(refusal(res));
    if (res.statusCode === 200) await parent(it.sub, it.top);
    await w.ok('POST', `/holds/${holdId}/lift`, { reason: 'reviewed with them' });
  }
  expect(seen).toEqual(['ENFORCEMENT_HOLD', 'ENFORCEMENT_HOLD', 'ENFORCEMENT_HOLD']);
});

it('the account, its group, the group it goes to and a new group below it, all at once', async () => {
  const it = await nested('2', [{ allowance: '100' }]);
  const target = await group(it.agreementId, it.top);
  expect([await served(), await served(), await served()]).toEqual([true, true, false]);
  const seen: Record<string, number> = {};
  for (let round = 0; round < 20; round += 1) {
    const work = [
      () => move(it.id, target),
      () => parent(target, null),
      () => parent(it.sub, null),
      () => move(it.id, null),
      async () => {
        const body = { agreementId: it.agreementId, name: randomUUID(), parentGroupId: target };
        const res = await w.raw('POST', '/quota-groups', body);
        return move(it.id, res.json<{ data: { id: string } }>().data.id);
      },
    ];
    const shifted = [...work.slice(round % 5), ...work.slice(0, round % 5)];
    for (const { statusCode } of await Promise.all(shifted.map((edit) => edit())))
      seen[statusCode] = (seen[statusCode] ?? 0) + 1;
    expect(await above(it.id), `round ${round}`).toContain(it.top);
    // Everything back under the limit, which is always possible.
    for (const id of [target, it.sub])
      expect((await parent(id, it.top)).statusCode).toBeLessThan(300);
    expect((await move(it.id, it.sub)).statusCode).toBe(200);
  }
  expect(Object.keys(seen).sort()).toEqual(['200', '409']);
  expect([await served(), await w.accepted([it.id])]).toEqual([false, 2]);
}, 60_000);

it.each([
  ['a new group and a former reference in one edit', true],
  ['a new group, then a former reference', false],
])(
  'every kind of edit in one family under load, %s',
  async (_, together) => {
    const supplierId = await w.supplierId();
    const [agreementId, second] = [await w.agreement(supplierId), await w.agreement(supplierId)];
    const poolId = await w.pool([customer.workspaceId]);
    const top = await group(agreementId);
    await w.quota(top, { allowance: '100000' }, 'QUOTA_GROUP');
    const groups = [await group(agreementId, top), await group(agreementId, top), top];
    const accounts: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const account = {
        quotaGroupId: groups[i % 3],
        supplierAccountReference: `own-${randomUUID()}`,
      };
      accounts.push(await w.account({ agreementId, poolId, quota: [], account }));
    }
    // References of archived accounts, in the same groups and in the other agreement.
    const plain = (extra: object) => ({
      displayName: `Plain ${randomUUID()}`,
      providerId: w.providerId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      ...extra,
    });
    const references: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      // Short: a file is refused with anything that looks like a key.
      const supplierAccountReference = `former-${randomUUID().slice(0, 13)}`;
      const place =
        i % 4 === 3 ? { agreementId: second } : { agreementId, quotaGroupId: groups[i % 3] };
      const { id } = await w.ok('POST', '/accounts', plain({ ...place, supplierAccountReference }));
      await w.ok('PATCH', `/accounts/${id}`, { supplierAccountReference: null });
      await archive(id);
      references.push(supplierAccountReference);
    }
    const before = await deadlocks();
    const statuses: Record<string, number> = {};
    const count = (key: string) => (statuses[key] = (statuses[key] ?? 0) + 1);
    const seen = async (what: string, call: Promise<{ statusCode: number }>) => {
      count(`${what} ${(await call).statusCode}`);
    };
    const edit = async (id: string, to: object, known: object) => {
      const bodies = together ? [{ ...to, ...known }] : [to, known];
      for (const body of bodies) await seen('edit', w.raw('PATCH', `/accounts/${id}`, body));
    };
    const cycle = async () => {
      const reason = { reason: 'the terms are read again' };
      await seen('suspend', w.raw('POST', `/agreements/${second}/suspend`, reason));
      const edited = await w.raw('PATCH', `/agreements/${second}`, { validTo: at(100) });
      await seen('agreement', Promise.resolve(edited));
      await seen(
        'approve',
        w.raw('POST', `/agreements/${second}/approve`, {
          version: edited.json<{ data: { version: number } }>().data.version,
          documentRef: 'DOC-2',
          attestation: 'I read the signed contract and it covers this use.',
        }),
      );
    };
    const imported = async (supplierAccountReference: string, quotaGroupId: string) => {
      const columns = {
        supplierAccountReference,
        displayName: 'Imported',
        agreementId,
        providerId: w.providerId,
        supplyType: 'SUBSCRIPTION_CAPACITY',
        quotaGroupId,
      };
      const csv = `${Object.keys(columns).join()}\n${Object.values(columns).join()}\n`;
      const res = await w.raw('POST', '/accounts/import', { csv, dryRun: false });
      await seen('import', Promise.resolve(res));
      if (res.statusCode < 300)
        for (const row of res.json<{ data: SupplyImportResultDto }>().data.rows)
          count(`import row ${row.ok ? 'ok' : row.code} 200`);
    };
    for (let round = 0; round < 10; round += 1) {
      const spare: string[] = [];
      for (let i = 0; i < 3; i += 1)
        spare.push(
          await w
            .ok('POST', '/accounts', plain({ agreementId, quotaGroupId: groups[i] }))
            .then(({ id }) => id),
        );
      const work: Promise<void>[] = [];
      for (const [i, id] of accounts.entries()) {
        const quotaGroupId = groups[(i % 2 === 0 ? round + i : 60 - round - i) % 3]!;
        const supplierAccountReference = references[(round * 5 + i) % references.length]!;
        work.push(
          seen('chat', w.chat(customer)),
          seen('chat', w.chat(customer)),
          edit(id, { quotaGroupId }, { supplierAccountReference }),
        );
      }
      const [one, two] = [groups[round % 2]!, groups[(round + 1) % 2]!];
      work.push(
        seen('parent', parent(one, two)),
        seen('parent', parent(two, round % 2 === 0 ? top : null)),
        seen('create', w.raw('POST', '/accounts', plain({ agreementId, quotaGroupId: one }))),
        seen(
          'create',
          w.raw(
            'POST',
            '/accounts',
            plain({
              agreementId,
              quotaGroupId: two,
              supplierAccountReference: references[(round * 7 + 6) % references.length],
            }),
          ),
        ),
        seen(
          'archive',
          w.raw('POST', '/accounts/bulk', {
            action: 'archive',
            accountIds: spare,
            reason: 'filed wrongly',
          }),
        ),
        imported(references[(round * 11 + 9) % references.length]!, one),
        cycle(),
      );
      await Promise.all(work);
    }
    const answer = JSON.stringify(statuses);
    // 400: two groups that change parents can ask for a cycle.
    const faults = Object.keys(statuses).filter(
      (key) => key !== 'parent 400' && !/ (2\d\d|409|503)$/.test(key),
    );
    expect(faults, answer).toEqual([]);
    // Otherwise the hunt has not met anybody.
    for (const what of ['chat', 'edit', 'parent', 'suspend', 'agreement', 'approve', 'archive'])
      expect(statuses[`${what} 200`] ?? 0, `${what} in ${answer}`).toBeGreaterThan(0);
    expect(await deadlocks(), answer).toBe(before);
    await w.expectClosedBooks(customer, accounts);
  },
  180_000,
);
