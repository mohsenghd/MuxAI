// What somebody stopped, a session without a recent proof must not start again. The sweep over the
// routes only sees refusals; here a request of a customer says whether anything really started.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { SessionPrincipal } from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
import { SupplyIncidentsService } from '../../../src/domains/gateway/supply/supply-incidents.service.ts';
import type { SessionClient, TestApp } from '../../identity/helpers.ts';
import { plainRoute } from './plain-route.ts';
import { FactoredOperator } from './second-factor.ts';
import { MODEL, SMALL_MODEL, World, type Customer } from './world.ts';

const STEP_UP = 'SECOND_FACTOR_STEP_UP';
const KEYS = '/api/workspaces/current/api-keys';
const SUPPLY = '/api/admin/supply';

let w: World;
let t: TestApp;
let operator: FactoredOperator;
beforeAll(async () => {
  w = await World.start();
  t = w.t;
});
beforeEach(async () => {
  t.clock.reset();
  operator = await FactoredOperator.create(t);
});
afterEach(() => w.retireAll());
afterAll(async () => {
  await w.stop();
});

type Change = [method: 'POST' | 'PUT' | 'PATCH', url: string, body: object];

const send = async ([method, url, body]: Change, session: SessionClient = operator.session) => {
  const res = await session.request(method, url, body);
  return res.statusCode < 300 ? 'OK' : res.json<{ error: { code: string } }>().error.code;
};
const prove = async () => expect((await operator.verify(operator.nextCode())).statusCode).toBe(200);
const serves = async (customer: Pick<Customer, 'apiKey'>, extra: object = {}) => {
  const { statusCode } = await w.chat(customer, extra);
  return statusCode === 200;
};

it('a provider, a route or a model that was stopped serves again only after a proof', async () => {
  const customer = await w.customer();
  const plain = await plainRoute(w);
  const { id: routeId, providerId } = await t.db.providerRoute.findFirstOrThrow({
    where: { modelId: plain.modelId },
  });
  const extra = { model: plain.modelId };
  const accepted = async () => (await w.supplierSideOf(plain)).accepted;
  expect(await serves(customer, extra)).toBe(true);
  // Each with a change that never asks, to hide the other one behind.
  const stops: [url: string, harmless: object][] = [
    [`/api/admin/providers/${providerId}`, { lowBalanceThreshold: null }],
    [`/api/admin/routes/${routeId}`, { priority: 1 }],
    [`/api/admin/models/${plain.modelId}`, { displayName: 'New name' }],
  ];
  for (const [url, harmless] of stops) {
    operator.outlive();
    expect(await send(['PATCH', url, { enabled: false }]), url).toBe('OK');
    const before = await accepted();
    expect(await serves(customer, extra), url).toBe(false);
    for (const body of [{ enabled: true }, { ...harmless, enabled: true }])
      expect(await send(['PATCH', url, body]), url).toBe(STEP_UP);
    expect(await serves(customer, extra), url).toBe(false);
    expect(await accepted(), url).toBe(before);
    await prove();
    expect(await send(['PATCH', url, { enabled: true }]), url).toBe('OK');
    expect(await serves(customer, extra), url).toBe(true);
    expect(await accepted(), url).toBe(before + 1);
  }
  await w.expectClosedBooks(customer, []);
});

it('a paused pool serves again, and a workspace gets into it, only after a proof', async () => {
  const owner = await w.customer();
  const stranger = await w.customer();
  const { poolId, accounts } = await w.supply(owner, 1);
  const url = `${SUPPLY}/pools/${poolId}`;
  expect([await serves(owner), await serves(stranger)]).toEqual([true, false]);
  operator.outlive();
  const everybody = [owner.workspaceId, stranger.workspaceId];
  expect(await send(['PATCH', url, { authorizedWorkspaceIds: everybody }])).toBe(STEP_UP);
  // Pausing never asks, but it must not carry the other change along.
  const both = { status: 'PAUSED', authorizedWorkspaceIds: everybody };
  expect(await send(['PATCH', url, both])).toBe(STEP_UP);
  expect([await serves(owner), await serves(stranger)]).toEqual([true, false]);
  expect(await send(['PATCH', url, { status: 'PAUSED' }])).toBe('OK');
  expect(await send(['PATCH', url, { status: 'ACTIVE' }])).toBe(STEP_UP);
  expect(await serves(owner)).toBe(false);
  expect(await w.accepted(accounts)).toBe(2);
  await prove();
  const open = { status: 'ACTIVE', authorizedWorkspaceIds: everybody };
  expect(await send(['PATCH', url, open])).toBe('OK');
  expect([await serves(owner), await serves(stranger)]).toEqual([true, true]);
  expect(await w.accepted(accounts)).toBe(4);
  await w.expectClosedBooks(owner, accounts);
  await w.expectClosedBooks(stranger, accounts);
});

it('the bulk route puts nothing into a pool that the single one refuses', async () => {
  const customer = await w.customer();
  const other = await w.customer();
  const { accounts } = await w.supply(other, 2);
  const poolId = await w.pool([customer.workspaceId]);
  const [first, second] = accounts as [string, string];
  const single = (accountId: string, body: object): Change => [
    'PUT',
    `${SUPPLY}/pools/${poolId}/members/${accountId}`,
    body,
  ];
  const bulk = (action: string, accountIds: string[]): Change => [
    'POST',
    `${SUPPLY}/accounts/bulk`,
    { action, poolId, accountIds },
  ];
  const members = () =>
    t.db.supplyPoolMember.findMany({
      where: { poolId },
      orderBy: { accountId: 'asc' },
      select: { accountId: true, enabled: true },
    });

  operator.outlive();
  for (const change of [
    single(first, {}),
    single(first, { enabled: true }),
    bulk('add_to_pool', [first]),
    bulk('add_to_pool', accounts),
  ])
    expect(await send(change), JSON.stringify(change)).toBe(STEP_UP);
  expect(await members()).toEqual([]);
  // Put in switched off it is in no service, and the bulk route must not switch it on.
  expect(await send(single(first, { enabled: false }))).toBe('OK');
  expect(await send(bulk('add_to_pool', [first]))).toBe(STEP_UP);
  expect(await members()).toEqual([{ accountId: first, enabled: false }]);
  expect(await serves(customer)).toBe(false);
  expect(await w.accepted(accounts)).toBe(0);

  await prove();
  expect(await send(bulk('add_to_pool', accounts))).toBe('OK');
  expect((await members()).map((m) => m.enabled)).toEqual([true, true]);
  expect(await serves(customer)).toBe(true);
  expect(await w.accepted(accounts)).toBe(1);

  // Taking out works at once, on both.
  operator.outlive();
  expect(await send(single(first, { enabled: false }))).toBe('OK');
  expect(await send(bulk('remove_from_pool', [second]))).toBe('OK');
  expect(await serves(customer)).toBe(false);
  expect(await w.accepted(accounts)).toBe(1);
  await w.expectClosedBooks(customer, accounts);
});

it('capacity reserved for one workspace reaches another only after a proof', async () => {
  const owner = await w.customer();
  const stranger = await w.customer();
  const reserved = { dedicatedWorkspaceId: owner.workspaceId };
  await w.ok('PUT', `/workspace-profiles/${owner.workspaceId}`, {
    segment: null,
    dataTags: [],
    dedicatedMode: 'DEDICATED_ONLY',
  });
  const both = [owner.workspaceId, stranger.workspaceId];
  const agreementId = await w.agreement(await w.supplierId());
  const served = async () => [await serves(owner), await serves(stranger)];

  // Reserved by the pool.
  const poolId = await w.pool(both, reserved);
  const inPool = await w.account({ agreementId, poolId });
  expect(await served()).toEqual([true, false]);
  operator.outlive();
  const pool = `${SUPPLY}/pools/${poolId}`;
  for (const body of [{ sharedOverflowAllowed: true }, { dedicatedWorkspaceId: null }])
    expect(await send(['PATCH', pool, body]), JSON.stringify(body)).toBe(STEP_UP);
  expect(await served()).toEqual([true, false]);
  await prove();
  expect(await send(['PATCH', pool, { sharedOverflowAllowed: true }])).toBe('OK');
  expect(await served()).toEqual([true, true]);
  // Closing it again works at once.
  operator.outlive();
  expect(await send(['PATCH', pool, { sharedOverflowAllowed: false }])).toBe('OK');
  expect(await served()).toEqual([true, false]);
  await w.retire(poolId);

  // Reserved by the account itself, in a pool that is open to both.
  const open = await w.pool(both);
  const own = await w.account({ agreementId, poolId: open, account: reserved });
  expect(await served()).toEqual([true, false]);
  const account = `${SUPPLY}/accounts/${own}`;
  for (const dedicatedWorkspaceId of [null, stranger.workspaceId])
    for (const body of [{ dedicatedWorkspaceId }, { maxConcurrency: 5, dedicatedWorkspaceId }])
      expect(await send(['PATCH', account, body]), JSON.stringify(body)).toBe(STEP_UP);
  expect(await send(['PATCH', account, { maxConcurrency: 5 }])).toBe('OK');
  expect(await served()).toEqual([true, false]);
  expect(await w.accepted([own])).toBe(2);
  await prove();
  expect(await send(['PATCH', account, { dedicatedWorkspaceId: null }])).toBe('OK');
  // The owner takes nothing but reserved capacity, and there is none left.
  expect(await served()).toEqual([false, true]);
  await w.expectClosedBooks(owner, [inPool, own]);
  await w.expectClosedBooks(stranger, [inPool, own]);
});

it('a model its supplier refused is asked for again only after a proof', async () => {
  const customer = await w.customer();
  const { accounts } = await w.supply(customer, 1);
  const [accountId = ''] = accounts;
  expect(await serves(customer)).toBe(true);
  const id = await t.app.get(SupplyIncidentsService).open({
    accountId,
    agreementId: null,
    providerId: w.providerId,
    failureClass: 'UNSUPPORTED_MODEL',
    code: 'unsupported_model',
    detail: 'the supplier does not offer it',
    modelId: MODEL,
  });
  operator.outlive();
  const url = `${SUPPLY}/incidents/${id}`;
  const resolve: Change = ['POST', `${url}/resolve`, { resolution: 'looked at it' }];
  expect(await serves(customer)).toBe(false);
  expect(await send(resolve)).toBe(STEP_UP);
  // Saying that somebody is on it works at once, and brings nothing back.
  expect(await send(['POST', `${url}/acknowledge`, {}])).toBe('OK');
  expect(await send(resolve)).toBe(STEP_UP);
  expect(await serves(customer)).toBe(false);
  expect(await w.accepted(accounts)).toBe(1);
  await prove();
  expect(await send(resolve)).toBe('OK');
  expect(await serves(customer)).toBe(true);
  expect(await w.accepted(accounts)).toBe(2);
  await w.expectClosedBooks(customer, accounts);
});

// The column of a route is on by default, so every other way to write one has to say off.
it('nothing is created switched on, and setting up again switches nothing on', async () => {
  operator.outlive();
  const tag = randomUUID().slice(0, 8);
  const create = async (path: string, body: object) => {
    const res = await operator.session.request('POST', `/api/admin/${path}`, body);
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ data: { id: string; enabled: boolean } }>().data;
  };
  const enabled = true;
  const provider = await create('providers', {
    kind: 'openai_compatible',
    name: `Created ${tag}`,
    baseUrl: `${w.supplier.url}/v1`,
    options: { requiresApiKey: false },
    enabled,
  });
  const { capabilities } = await t.db.aiModel.findUniqueOrThrow({ where: { id: MODEL } });
  const model = await create('models', {
    id: `vega-${tag}`,
    displayName: tag,
    capabilities,
    contextWindow: 1000,
    maxOutputTokens: 100,
    enabled,
  });
  const route = await create('routes', {
    modelId: model.id,
    providerId: provider.id,
    upstreamModel: MODEL,
    enabled,
  });
  const where = (id: string) => ({ where: { id } });
  expect((await t.db.gatewayProvider.findUniqueOrThrow(where(provider.id))).enabled).toBe(false);
  expect((await t.db.aiModel.findUniqueOrThrow(where(model.id))).enabled).toBe(false);
  expect((await t.db.providerRoute.findUniqueOrThrow(where(route.id))).enabled).toBe(false);

  // The fixtures of the demo are written without `enabled`; what is there stays as it is.
  const { routeId } = SYNTHETIC_MODELS.find(({ id }) => id === SMALL_MODEL)!;
  const urls = [
    `/api/admin/routes/${routeId}`,
    `/api/admin/models/${SMALL_MODEL}`,
    `/api/admin/providers/${w.providerId}`,
  ];
  try {
    for (const url of urls) expect(await send(['PATCH', url, { enabled: false }]), url).toBe('OK');
    await t.app.get(SyntheticCatalogService).ensure();
    const states = [
      await t.db.providerRoute.findUniqueOrThrow(where(routeId)),
      await t.db.aiModel.findUniqueOrThrow(where(SMALL_MODEL)),
      await t.db.gatewayProvider.findUniqueOrThrow(where(w.providerId)),
    ];
    expect(states.map((row) => row.enabled)).toEqual([false, false, false]);
  } finally {
    for (const url of urls) await w.operator.request('PATCH', url, { enabled: true });
  }
});

it('an expired or capped key spends again only after a proof', async () => {
  const customer = await workspaceOf(operator);
  const { accounts } = await w.supply(customer, 1);
  const key = async (body: object) => {
    const res = await operator.session.request('POST', KEYS, body);
    expect(res.statusCode, res.body).toBe(201);
    const { apiKey, secret } = res.json<{ data: { apiKey: { id: string }; secret: string } }>()
      .data;
    return { apiKey: secret, url: `${KEYS}/${apiKey.id}` };
  };
  const inAMinute = new Date(t.clock.now().getTime() + 60_000).toISOString();
  const expired = await key({ name: 'expired', expiresAt: inAMinute });
  const capped = await key({ name: 'capped', spendingLimit: '0.000000001' });
  operator.outlive();
  const spent = () => t.db.usageRecord.count({ where: { workspaceId: customer.workspaceId } });
  const cases: [name: string, key: { apiKey: string; url: string }, freed: object, more: object][] =
    [
      ['expired', expired, { expiresAt: null }, { expiresAt: '2099-01-01T00:00:00.000Z' }],
      ['capped', capped, { spendingLimit: null }, { spendingLimit: '10' }],
    ];
  for (const [name, { url, ...holder }, freed, more] of cases) {
    const before = await spent();
    expect(await serves(holder), name).toBe(false);
    for (const body of [freed, more, { name: 'renamed', ...freed }])
      expect(await send(['PATCH', url, body]), name).toBe(STEP_UP);
    // A new name asks nothing and frees nothing.
    expect(await send(['PATCH', url, { name: `${name} still` }]), name).toBe('OK');
    expect(await serves(holder), name).toBe(false);
    expect(await spent(), name).toBe(before);
    expect(await w.accepted(accounts), name).toBe(before);
    await prove();
    expect(await send(['PATCH', url, freed]), name).toBe('OK');
    expect(await serves(holder), name).toBe(true);
    expect(await spent(), name).toBe(before + 1);
    operator.outlive();
  }
  await w.expectClosedBooks(customer, accounts);
});

/** The operator's own workspace as a customer with money: an admin who has a second factor. */
async function workspaceOf({ actor, session }: FactoredOperator): Promise<Customer> {
  const { workspaceId } = await t.db.membership.findFirstOrThrow({
    where: { userId: actor.userId },
  });
  const principal: SessionPrincipal = {
    kind: 'session',
    userId: actor.userId,
    sessionId: 'test',
    workspaceId,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
  };
  await w.fund({ principal });
  return { workspaceId, apiKey: '', admin: session, member: session, principal };
}
