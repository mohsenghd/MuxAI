// Two customers and capacity that belongs to one of them. The other one tries every door, and
// everything a customer can read is searched for traces of the supply behind it.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { RoutingPlanDto } from '@muxai/contracts';
import { BatchService } from '../../../src/domains/gateway/batch/batch.service.ts';
import { listRoutes } from '../../isolation/route-map.ts';
import { at, MODEL, supplierName, World, type Customer } from './world.ts';

/** Marks everything of the supply side that has a free text. */
const CANARY = 'Zirkonia';
const SECRET = `canary-${randomUUID()}`;
let w: World;
let owner: Customer;
let stranger: Customer;
beforeAll(async () => {
  w = await World.start();
  owner = await w.customer({ seats: true });
  stranger = await w.customer({ seats: true });
});
afterEach(async () => {
  await w.retireAll();
  await w.control.faults({});
  w.t.clock.reset();
});
afterAll(async () => {
  await w.stop();
});

/** "No source", in the words of each dialect. */
const REFUSED = /no_eligible_route|No provider is currently available/i;
const message = { role: 'user', content: 'Hello' };
type Reply = { statusCode: number; body: string; headers: object };

/** Every way a customer can cause a model call. */
const surfaces: Record<string, (c: Customer) => Promise<Reply>> = {
  'chat completions': (c) => w.chat(c),
  'chat completions, streamed': (c) => w.chat(c, { stream: true }),
  responses: (c) => v1(c, '/v1/responses', { model: MODEL, input: 'Hello', max_output_tokens: 60 }),
  'anthropic messages': (c) =>
    v1(c, '/v1/messages', { model: MODEL, max_tokens: 60, messages: [message] }),
  gemini: (c) =>
    v1(c, `/v1beta/models/${MODEL}:generateContent`, {
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      generationConfig: { maxOutputTokens: 60 },
    }),
  batch,
  'studio temporary chat': (c) =>
    c.member.request('POST', '/api/studio/temporary/messages', {
      model: MODEL,
      messages: [{ role: 'user', text: 'Hello' }],
    }),
  'studio playground': (c) =>
    c.admin.request('POST', '/api/studio/playground/run', {
      model: MODEL,
      prompt: 'Hello',
      maxOutputTokens: 60,
    }),
  'studio comparison': (c) =>
    c.admin.request('POST', '/api/studio/compare/run', {
      model: MODEL,
      prompt: 'Hello',
      maxOutputTokens: 60,
    }),
  'studio conversation': async (c) => {
    const created = await c.member.request('POST', '/api/studio/conversations', { model: MODEL });
    const { id } = created.json<{ data: { id: string } }>().data;
    return c.member.request('POST', `/api/studio/conversations/${id}/messages`, { text: 'Hello' });
  },
};

function v1(c: Customer, url: string, payload: object): Promise<Reply> {
  return w.t.app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${c.apiKey}`, 'anthropic-version': '2023-06-01' },
    payload,
  });
}

async function batch(c: Customer): Promise<Reply> {
  const { app } = w.t;
  const created = await v1(c, '/v1/batches', {
    endpoint: '/v1/chat/completions',
    requests: [{ custom_id: 'one', body: { model: MODEL, max_tokens: 60, messages: [message] } }],
  });
  expect(created.statusCode, created.body).toBe(200);
  const { id } = JSON.parse(created.body) as { id: string };
  await app.get(BatchService).runWaiting();
  return app.inject({
    method: 'GET',
    url: `/v1/batches/${id}/results`,
    headers: { authorization: `Bearer ${c.apiKey}` },
  });
}

/** Ways to give capacity to one workspace only. */
const EXCLUSIVE = {
  'a dedicated account': (c: Customer) => ({
    account: { dedicatedWorkspaceId: c.workspaceId },
    pool: { dedicatedWorkspaceId: c.workspaceId, authorizedWorkspaceIds: null },
  }),
  'a pool with a list': (c: Customer) => ({
    pool: { authorizedWorkspaceIds: [c.workspaceId] },
  }),
  'an agreement for one customer': (c: Customer) => ({
    pool: { authorizedWorkspaceIds: null },
    agreement: { customerScope: 'RESTRICTED', permittedWorkspaceIds: [c.workspaceId] },
  }),
} satisfies Record<
  string,
  (c: Customer) => { account?: object; pool?: object; agreement?: object }
>;

const profile = (c: Customer, dedicatedMode: string) =>
  w.ok('PUT', `/workspace-profiles/${c.workspaceId}`, {
    segment: null,
    dataTags: [],
    dedicatedMode,
  });

it.each(Object.entries(EXCLUSIVE))(
  '%s is out of reach for the other workspace',
  async (_, how) => {
    const { account, pool, agreement } = { account: {}, agreement: {}, ...how(owner) };
    const agreementId = await w.agreement(await w.supplierId(), {
      studioUseAllowed: true,
      ...agreement,
    });
    const poolId = await w.pool([], pool);
    const id = await w.account({ agreementId, poolId, account });
    const usageRecords = () =>
      w.t.db.usageRecord.count({ where: { workspaceId: stranger.workspaceId } });
    const recordsBefore = await usageRecords();

    for (const mode of ['SHARED_ONLY', 'DEDICATED_WITH_SHARED_FALLBACK', 'DEDICATED_ONLY']) {
      await profile(stranger, mode);
      for (const [name, call] of Object.entries(surfaces)) {
        const res = await call(stranger);
        expect(res.body, name).toMatch(REFUSED);
        expect(await w.accepted([id]), name).toBe(0);
      }
      const plan = await w.ok<RoutingPlanDto>('POST', '/routing/simulate', {
        modelId: MODEL,
        workspaceId: stranger.workspaceId,
      });
      expect(plan.candidates.filter((c) => c.accountId === id && c.eligible)).toEqual([]);
    }
    expect(await w.reservations([id])).toEqual([]);
    expect(await usageRecords()).toBe(recordsBefore);

    // Not as a fallback either, when the stranger has a source of its own that fails.
    await profile(stranger, 'DEDICATED_WITH_SHARED_FALLBACK');
    const own = await w.supply(stranger, 1);
    await w.control.faults({ accountId: supplierName(own.accounts[0]!), serverError: 500 });
    expect((await w.chat(stranger)).statusCode).toBeGreaterThanOrEqual(500);
    expect(await w.accepted([id])).toBe(0);
    await w.retire(own.poolId);

    // The same doors are open for the owner, so the refusals above mean something.
    await profile(owner, Object.keys(account).length > 0 ? 'DEDICATED_ONLY' : 'SHARED_ONLY');
    let served = 0;
    for (const [name, call] of Object.entries(surfaces)) {
      const res = await call(owner);
      expect(res.body, name).not.toMatch(REFUSED);
      expect(await w.accepted([id]), `${name}: ${res.body}`).toBe((served += 1));
    }
    await w.expectClosedBooks(owner, [id]);
    await w.expectClosedBooks(stranger, [id]);
    await w.retire(poolId);
  },
  180_000,
);

it('nothing a customer receives or reads names the supply behind it', async () => {
  const supplierId = (
    await w.ok('POST', '/suppliers', { name: `${CANARY} Trading`, billingCurrency: 'USD' })
  ).id;
  const agreementId = await w.agreement(supplierId, {
    name: `${CANARY} frame contract`,
    studioUseAllowed: true,
    notes: `${CANARY} notes`,
  });
  const reseller = await w.customer({ seats: true });
  await w.t.identity.setReseller(reseller.workspaceId, true);
  const poolId = await w.pool([owner.workspaceId, reseller.workspaceId], {
    name: `${CANARY} pool ${randomUUID()}`,
  });
  await profile(owner, 'SHARED_ONLY');
  const accounts: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    accounts.push(
      await w.account({
        agreementId,
        poolId,
        account: {
          displayName: `${CANARY} account ${i}`,
          supplierAccountReference: `${CANARY}-REF-${randomUUID()}`,
          notes: CANARY,
        },
        supplier: { secret: i === 0 ? SECRET : `${SECRET}x` },
      }),
    );
  }
  const names = [CANARY, SECRET, supplierId, agreementId, poolId, ...accounts];
  names.push(...accounts.map(supplierName), w.supplier.url, new URL(w.supplier.url).port);
  const seen: string[] = [];
  /** Field names of the supply side, whatever they contain. */
  const fields =
    /"(\w*suppl\w*|capacity\w*|agreement\w*|poolId|costBasis|costRate\w*|landed\w*|planning\w*|providerId|routeId|quotaGroup\w*|failureClass)"\s*:/i;
  const inspect = (where: string, { body, headers }: Reply): void => {
    const text = `${JSON.stringify(headers)}\n${body}`;
    for (const name of names) if (text.includes(name)) seen.push(`${where}: ${name}`);
    const field = fields.exec(body);
    if (field) seen.push(`${where}: field ${field[1]}`);
  };

  const customers = { owner, reseller };
  let served = 0;
  for (const [who, customer] of Object.entries(customers)) {
    for (const [name, call] of Object.entries(surfaces)) {
      const res = await call(customer);
      inspect(`${who} ${name}`, res);
      // Otherwise there was nothing to leak.
      expect(await w.accepted(accounts), `${who} ${name}: ${res.body}`).toBe((served += 1));
    }
  }
  // Every way the supply can fail.
  const account = { accountId: null };
  for (const fault of [
    { serverError: 500 },
    { rateLimit: { scope: 'account' as const, resetSeconds: 60 } },
    { midStreamCut: { afterTokens: 3 } },
    { authFailure: true },
    { policyRestriction: true },
  ]) {
    await w.control.faults({ ...account, ...fault });
    for (const name of ['chat completions, streamed', 'anthropic messages', 'studio playground'])
      inspect(`${name} under ${Object.keys(fault)[0]}`, await surfaces[name]!(owner));
  }
  await w.control.faults({});
  inspect('refused', await surfaces['chat completions']!(owner));

  // Everything readable, by every role, with the ids the customer really has.
  const { db } = w.t;
  const request = await db.gatewayRequest.findFirstOrThrow({
    where: { workspaceId: owner.workspaceId },
  });
  const conversation = await db.gatewayRequest.count({
    where: { workspaceId: owner.workspaceId, surface: { startsWith: 'studio' } },
  });
  expect(conversation).toBeGreaterThan(0);
  let read = 0;
  const routes = listRoutes(w.t).filter(
    (r) => r.method === 'GET' && !['operator', 'api_key'].includes(r.access),
  );
  for (const [who, customer] of Object.entries(customers)) {
    for (const { path, name } of routes) {
      const url = path.replace(':kind', 'usage').replace(/:\w+/, request.id).replace(/:\w+/g, '0');
      const query = /report|usage|export/.test(path)
        ? `?from=${encodeURIComponent(at(-2))}&to=${encodeURIComponent(at(1))}`
        : '';
      for (const session of [customer.admin, customer.member]) {
        let res: Reply = await session.request('GET', `${url}${query}`);
        if (res.statusCode === 400) res = await session.request('GET', url);
        if (res.statusCode === 200) read += 1;
        inspect(`${who} ${name}`, res);
      }
    }
    for (const path of ['/v1/models', `/v1/models/${MODEL}`, '/v1beta/models', '/v1/batches']) {
      inspect(
        `${who} ${path}`,
        await w.t.app.inject({
          method: 'GET',
          url: path,
          headers: { authorization: `Bearer ${customer.apiKey}` },
        }),
      );
    }
  }
  expect(read).toBeGreaterThan(60);
  await w.retire(poolId);
  expect([...new Set(seen)]).toEqual([]);
}, 180_000);

it('the supply routes give an outsider the same answer for what exists and what does not', async () => {
  const { accounts, poolId, agreementId } = await w.supply(owner, 1);
  const real: Record<string, string> = {
    accounts: accounts[0]!,
    pools: poolId,
    agreements: agreementId,
  };
  const routes = listRoutes(w.t).filter((r) => r.path.startsWith('/api/admin/supply'));
  expect(routes.length).toBeGreaterThan(70);
  const callers: [string, (method: 'GET', url: string) => Promise<Reply>, number][] = [
    ['admin', (m, url) => owner.admin.request(m, url, m === 'GET' ? undefined : {}), 403],
    ['member', (m, url) => owner.member.request(m, url, m === 'GET' ? undefined : {}), 403],
    [
      'api key',
      (method, url) =>
        w.t.app.inject({ method, url, headers: { authorization: `Bearer ${owner.apiKey}` } }),
      401,
    ],
    ['nobody', (method, url) => w.t.app.inject({ method, url }), 401],
  ];
  const wrong: string[] = [];
  for (const { method, path, name } of routes) {
    const section = path.split('/')[4] ?? '';
    const url = (id: string) => path.replace(/:\w+/g, id);
    for (const [who, call, status] of callers) {
      const [existing, missing] = [
        await call(method as 'GET', url(real[section] ?? 'x')),
        await call(method as 'GET', url('does-not-exist')),
      ];
      if (existing.statusCode !== status || existing.body !== missing.body)
        wrong.push(`${who} ${name}: ${existing.statusCode} ${missing.statusCode}`);
    }
  }
  expect(wrong).toEqual([]);
  await w.retire(poolId);
}, 120_000);
