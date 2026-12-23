// The connection of an account moves while keys are stored, references taken over, holds placed and
// customers served; and a hold meets a change of the group structure at the same moment.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Gate } from './overlap.ts';
import { deadlocksOf, structure, type Nested } from './structure.ts';
import { World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let gate: Gate;
let second: string;
const deadlocks = () => deadlocksOf(w.t.db);
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
  gate = await Gate.open(w.t.env.DATABASE_URL);
  const { kind, baseUrl, supplyType } = await w.t.db.gatewayProvider.findUniqueOrThrow({
    where: { id: w.providerId },
  });
  second = `second-${randomUUID()}`;
  await w.t.db.gatewayProvider.create({
    data: { id: second, name: second, kind, baseUrl, supplyType, enabled: true },
  });
});
afterEach(() => w.retireAll());
afterAll(async () => {
  await gate.close();
  await w.stop();
});
const { served, group, parent, nested, bare, archive } = structure(() => ({
  w,
  customer,
}));
const put = (id: string, apiKey: string, takeOver?: object) =>
  w.raw('PUT', `/accounts/${id}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey } },
    ...(takeOver ? { takeOver } : {}),
  });
const anyKey = () => `syn_nobody_${randomUUID().replaceAll('-', '')}`;
const statusOf = (res: { statusCode: number }) => res.statusCode;
const refusal = (res: { json: () => unknown }) =>
  (res.json() as { error?: { details?: { reason?: { code: string } } } }).error?.details?.reason
    ?.code ?? null;

describe('the connection moves together with the reference', () => {
  it('while another account of the same connection gets its key', async () => {
    const it = await nested('1000', []);
    for (let round = 0; round < 10; round += 1) {
      const former = `former-${randomUUID()}`;
      const one = await bare(it, { supplierAccountReference: former });
      const two = await bare(it);
      expect(statusOf(await put(one, anyKey()))).toBe(200);
      const before = await deadlocks();
      const { waited, answers } = await gate.overlap(
        [
          'supply_account_identities',
          'INSERT',
          `NEW.kind = 'REFERENCE' AND NEW.value = '${former}'`,
        ],
        () =>
          w.raw('PATCH', `/accounts/${one}`, {
            providerId: second,
            supplierAccountReference: `next-${randomUUID()}`,
          }),
        () => put(two, anyKey()),
      );
      expect({ waited, answers: answers.map(statusOf) }).toEqual({
        waited: true,
        answers: [200, 200],
      });
      expect((await deadlocks()) - before).toBe(0);
      const moved = await w.t.db.supplyAccount.findUniqueOrThrow({ where: { id: one } });
      // The key was entered for the other connection.
      expect([moved.providerId, moved.credentialId]).toEqual([second, null]);
    }
  }, 60_000);

  it('under load: moves both ways, keys, take-overs, references, holds, parents and requests', async () => {
    const it = await nested('100000', []);
    const other = await group(it.agreementId, it.top);
    const held = await bare(it, { quotaGroupId: other });
    const moving = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        bare(it, {
          quotaGroupId: i % 2 ? it.sub : other,
          supplierAccountReference: `own-${randomUUID()}`,
          providerId: i % 3 ? w.providerId : second,
        }),
      ),
    );
    // Keys and references that archived accounts leave behind.
    const left: { key: string; reference: string }[] = [];
    for (let i = 0; i < 8; i += 1) {
      const [key, reference] = [anyKey(), `former-${randomUUID()}`];
      const id = await bare(it, { quotaGroupId: other, supplierAccountReference: reference });
      expect(statusOf(await put(id, key))).toBe(200);
      await w.ok('PATCH', `/accounts/${id}`, { supplierAccountReference: null });
      await archive(id);
      left.push({ key, reference });
    }
    const before = await deadlocks();
    const statuses: Record<string, number> = {};
    const seen = async (what: string, call: Promise<{ statusCode: number }>) => {
      const name = `${what} ${statusOf(await call)}`;
      statuses[name] = (statuses[name] ?? 0) + 1;
    };
    const heldAndLifted = async () => {
      const res = await w.raw('POST', '/holds', {
        scope: 'ACCOUNT',
        scopeId: held,
        detail: 'they called',
      });
      await seen('hold', Promise.resolve(res));
      const { id } = res.json<{ data: { id: string } }>().data;
      await seen('lift', w.raw('POST', `/holds/${id}/lift`, { reason: 'reviewed with them' }));
    };
    for (let round = 0; round < 15; round += 1) {
      const work: Promise<void>[] = [heldAndLifted()];
      for (const [i, id] of moving.entries()) {
        const one = left[(round * 3 + i) % left.length]!;
        const providerId = (round + i) % 2 ? w.providerId : second;
        const quotaGroupId = (round + i) % 3 ? it.sub : other;
        work.push(
          seen('chat', w.chat(customer)),
          seen(
            'move',
            w.raw('PATCH', `/accounts/${id}`, {
              providerId,
              quotaGroupId,
              supplierAccountReference: one.reference,
            }),
          ),
          seen('key', put(id, i % 2 ? one.key : anyKey(), { reason: 'filed wrongly' })),
        );
      }
      work.push(
        seen('parent', parent(it.sub, round % 2 ? null : it.top)),
        seen('parent', parent(other, round % 2 ? it.top : null)),
      );
      await Promise.all(work);
      await parent(it.sub, it.top);
      await parent(other, it.top);
    }
    const answer = JSON.stringify(statuses);
    expect(
      Object.keys(statuses).filter((key) => !/ (200|201|409)$/.test(key)),
      answer,
    ).toEqual([]);
    expect(statuses['chat 200'], answer).toBe(90);
    for (const what of ['move', 'key', 'parent'])
      expect(statuses[`${what} 200`] ?? 0, answer).toBeGreaterThan(0);
    expect((await deadlocks()) - before, answer).toBe(0);
    await w.expectClosedBooks(customer, [it.id]);
  }, 120_000);
});

describe('a hold keeps the structure as it is', () => {
  const hold = (scope: string, scopeId: string) =>
    w.raw('POST', '/holds', { scope, scopeId, detail: 'they called' });
  const parentOf = async (id: string) =>
    (await w.t.db.supplyQuotaGroup.findUniqueOrThrow({ where: { id } })).parentGroupId;

  it.each(['hold first', 'parent first'])(
    'at the same moment, %s: the hold binds what it bound',
    async (order) => {
      for (let round = 0; round < 5; round += 1) {
        const it: Nested = await nested('1000', [{ allowance: '1000' }]);
        const place = () => hold('QUOTA_GROUP', it.top);
        const leave = () => parent(it.sub, null);
        const { answers } =
          order === 'hold first'
            ? await gate.overlap(
                ['supply_enforcement_holds', 'INSERT', `NEW.scope_id = '${it.top}'`],
                place,
                leave,
              )
            : await gate.overlap(
                ['supply_quota_groups', 'UPDATE', `NEW.id = '${it.sub}'`],
                leave,
                place,
              );
        const [held, left] = order === 'hold first' ? answers : [answers[1], answers[0]];
        expect(statusOf(held)).toBeLessThan(300);
        expect([200, 409]).toContain(statusOf(left));
        // One after the other: a group that had left before is not held, one that stayed is.
        const inside = (await parentOf(it.sub)) === it.top;
        expect({ inside, served: await served() }).toEqual({ inside, served: !inside });
        if (order === 'hold first')
          expect([inside, refusal(left)]).toEqual([true, 'ENFORCEMENT_HOLD']);
        await w.retireAll();
      }
    },
    60_000,
  );

  it.each(['the group', 'a subgroup', 'the group above', 'the agreement', 'an archived account'])(
    'on %s, also for a change that only adds limits',
    async (where) => {
      const it = await nested('1000', []);
      const below = await group(it.agreementId, it.sub);
      const deep = await bare(it, { quotaGroupId: below });
      const stricter = await group(it.agreementId, it.top);
      const [scope, scopeId] = (
        {
          'the group': ['QUOTA_GROUP', it.sub],
          'a subgroup': ['QUOTA_GROUP', below],
          'the group above': ['QUOTA_GROUP', it.top],
          'the agreement': ['AGREEMENT', it.agreementId],
          'an archived account': ['ACCOUNT', deep],
        } as const
      )[where]!;
      const placed = await hold(scope, scopeId);
      expect(statusOf(placed), placed.body).toBeLessThan(300);
      if (where === 'an archived account') await archive(deep);
      const seen = [];
      for (const to of [stricter, null]) seen.push(refusal(await parent(it.sub, to)));
      expect({ seen, parent: await parentOf(it.sub) }).toEqual({
        seen: ['ENFORCEMENT_HOLD', 'ENFORCEMENT_HOLD'],
        parent: it.top,
      });
      const { id } = placed.json<{ data: { id: string } }>().data;
      await w.ok('POST', `/holds/${id}/lift`, { reason: 'reviewed with them' });
      expect(statusOf(await parent(it.sub, stricter))).toBe(200);
    },
  );
});
