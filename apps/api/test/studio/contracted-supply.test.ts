// Studio on contracted capacity (Phase 3): a member's turn through the real Studio endpoints, with
// real inventory, agreement gate, capacity engine, billing and router, against the local fixture of
// a contracted supplier. One agreement, seller account and connection per case; only the connection
// under test has routing on.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  type ConversationDto,
  type SessionPrincipal,
  type StudioContextDto,
  type SupplyAccountDto,
} from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type SyntheticSupplier,
} from '../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { SyntheticCatalogService } from '../../src/domains/gateway/synthetic-catalog.service.ts';
import { ApiKeyService } from '../../src/domains/identity/api-keys/api-key.service.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';
import { events } from './harness.ts';
import { principalOf, setUpBilling } from './subscription.ts';

const PORT = 4134;
const DAY = 86_400_000;
const TOKEN = 'studio-contracted-control-token';
const [MODEL, API_MODEL] = SYNTHETIC_MODELS;
const PROFILE = { profileId: 'synthetic-contracted-bundle', profileVersion: 1, region: 'local' };
const UPSTREAM = 'synthetic-bundle-chat';
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const rows = (value: unknown) =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

type Case = 'apiAndStudio' | 'apiOnly' | 'studioOnly' | 'restricted';
interface Connection {
  /** The connection record; also the provider row that routes to it. */
  provider: string;
  account: string;
  sellerId: string;
  key: string;
}
interface Member {
  userId: string;
  workspaceId: string;
  principal: SessionPrincipal;
  call(method: 'GET' | 'POST', url: string, payload?: object): ReturnType<TestApp['app']['inject']>;
}

let supplier: SyntheticSupplier;
let t: TestApp;
let operator: SessionClient;
let member: Member;
let outsider: Member;
let apiKey: string;
const connections = {} as Record<Case, Connection>;
// What `afterAll` puts back: other suites share these fixture rows on the same database, and the
// synthetic catalog leaves operator changes alone.
const made: string[] = [];
let switchedOff: string[] = [];
let rateRules: Awaited<ReturnType<TestApp['db']['gatewayRateLimitRule']['findMany']>> = [];
const seller = () => syntheticControl(supplier.url, TOKEN).contracted;
const witness = async (name: Case) =>
  (await seller().state()).accounts.find((a) => a.id === connections[name].sellerId)!;
const witnesses = async () => (await seller().state()).accounts;

async function ok<R = { id: string; version: number }>(
  method: 'POST' | 'PUT',
  path: string,
  body?: object,
): Promise<R> {
  const res = await operator.request(method, `/api/admin/supply${path}`, body);
  expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
  return res.json<{ data: R }>().data;
}

async function signIn(billing: Awaited<ReturnType<typeof setUpBilling>>): Promise<Member> {
  const actor = await createUser(t);
  const workspaceId = await createWorkspaceWith(t, actor, 'ADMIN');
  const principal = principalOf(actor.userId, workspaceId);
  await billing.subscribe(principal, actor.userId);
  await billing.fundWallet(principal, '30000000');
  const session = await login(t, actor);
  const headers = { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken };
  const cookies = { [SESSION_COOKIE]: session.token };
  return {
    userId: actor.userId,
    workspaceId,
    principal,
    call: (method, url, payload) =>
      t.app.inject({ method, url, headers, cookies, ...(payload ? { payload } : {}) }),
  };
}

/** The connection that has routing on, if any. */
let routed: Case | null = null;

/** Routing on for this connection only. */
async function only(name: Case): Promise<void> {
  if (routed === name) return;
  const set = (which: Case, enabled: boolean) =>
    ok('POST', `/accounts/${connections[which].account}/routing`, { enabled });
  if (routed) await set(routed, false);
  await set(name, true);
  routed = name;
}

/** A new stored conversation and one streamed turn in it. */
async function turn(who: Member, text = 'Hello') {
  const created = await who.call('POST', '/api/studio/conversations', { model: MODEL!.id });
  expect(created.statusCode, created.body).toBe(201);
  const conversationId = created.json<{ data: ConversationDto }>().data.id;
  const res = await who.call('POST', `/api/studio/conversations/${conversationId}/messages`, {
    text,
  });
  return { res, conversationId };
}

const viaApi = () =>
  t.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: { model: MODEL!.id, max_tokens: 60, messages: [{ role: 'user', content: 'Hello' }] },
  });

/** The model as Studio offers it to this member. */
async function offered(who: Member, model = MODEL!.id) {
  const res = await who.call('GET', '/api/studio/context');
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ data: StudioContextDto }>().data.models.find((m) => m.id === model);
}

const usageOf = (who: Member) =>
  t.db.usageRecord.findMany({
    where: { workspaceId: who.workspaceId },
    orderBy: { createdAt: 'asc' },
    include: { attempts: true },
  });

/** The turn was answered, from `name`, with one charge to the member's allowance. */
async function expectServed(who: Member, name: Case) {
  const before = await witness(name);
  const known = new Set((await usageOf(who)).map((r) => r.id));
  const { res, conversationId } = await turn(who);
  expect(res.statusCode, res.body).toBe(200);
  const stream = events(res.payload);
  expect(stream.at(-1)).toMatchObject({ type: 'finish', status: 'COMPLETE' });
  const added = (await usageOf(who)).filter((r) => !known.has(r.id));
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({
    funding: 'SUBSCRIPTION',
    surface: 'studio_chat',
    attempts: [
      {
        result: 'success',
        providerId: connections[name].provider,
        supplyAccountId: connections[name].account,
        costBasis: 'FIXED_CAPACITY',
      },
    ],
  });
  expect((await witness(name)).accepted).toBe(before.accepted + 1);
  return { res, conversationId, record: added[0]!, before };
}

/** Nothing was answered, sent to any seller account or charged. */
async function expectRefused(who: Member) {
  const before = rows(await witnesses());
  const charged = async () => (await usageOf(who)).reduce((sum, r) => sum + r.charged, 0n);
  const spent = await charged();
  const { res, conversationId } = await turn(who);
  expect(res.statusCode, res.body).toBe(503);
  expect(res.json()).toMatchObject({ error: { code: 'NO_ELIGIBLE_ROUTE' } });
  expect(rows(await witnesses())).toBe(before);
  expect(await charged()).toBe(spent);
  expect(await t.db.studioMessage.count({ where: { conversationId } })).toBe(0);
  return res;
}

beforeAll(async () => {
  supplier = await startSyntheticSupplier({ port: PORT, controlToken: TOKEN });
  t = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: supplier.url } });
  operator = await login(t, await createUser(t, { isPlatformOperator: true }));
  const billing = await setUpBilling(t.app);
  await t.app.get(SyntheticCatalogService).ensure();
  rateRules = await t.db.gatewayRateLimitRule.findMany();
  await t.db.gatewayRateLimitRule.deleteMany();
  await t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId: MODEL!.id, prices: MODEL!.suggestedPrices });
  member = await signIn(billing);
  outsider = await signIn(billing);
  apiKey = (
    await t.app.get(ApiKeyService).create(member.workspaceId, member.principal, { name: 'k' })
  ).secret;

  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Studio contracted ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  // Both workspaces may use the pool, so that only the agreement can keep one of them out.
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Studio contracted ${randomUUID()}`,
    authorizedWorkspaceIds: [member.workspaceId, outsider.workspaceId],
  });
  const cases: Record<Case, object> = {
    apiAndStudio: { apiDistributionAllowed: true, studioUseAllowed: true, customerScope: 'ANY' },
    apiOnly: { apiDistributionAllowed: true, studioUseAllowed: false, customerScope: 'ANY' },
    studioOnly: { apiDistributionAllowed: false, studioUseAllowed: true, customerScope: 'ANY' },
    restricted: {
      apiDistributionAllowed: true,
      studioUseAllowed: true,
      customerScope: 'RESTRICTED',
      permittedWorkspaceIds: [member.workspaceId],
    },
  };
  /**
   * The operator's own calls: an approved agreement, its connection with one model, a seller account
   * of its own, the confirmed hard stop of the seller, and the account active but not yet routed.
   */
  const connect = async (name: string, terms: object, modelId: string): Promise<Connection> => {
    const agreement = await ok('POST', '/agreements', {
      supplierId,
      name: `${name} ${randomUUID()}`,
      validFrom: at(-1),
      validTo: at(90),
      capacitySharing: 'UNRESTRICTED',
      ...terms,
    });
    await ok('POST', `/agreements/${agreement.id}/submit`);
    await ok('POST', `/agreements/${agreement.id}/approve`, {
      version: agreement.version,
      documentRef: 'DOC-1',
      attestation: 'I read the signed contract and it covers this use.',
    });
    const { id: provider } = await ok('POST', '/connections', {
      name: `${name} ${randomUUID()}`,
      agreementId: agreement.id,
      ...PROFILE,
      commercialMode: 'BUNDLE',
      accessMethod: 'PROGRAMMATIC_CREDENTIAL',
    });
    made.push(provider);
    await ok('PUT', `/connections/${provider}/models`, {
      models: [{ modelId, upstreamModel: UPSTREAM, enabled: true }],
    });
    await ok('POST', `/connections/${provider}/enabled`, { enabled: true });
    const { id: account } = await ok<SupplyAccountDto>('POST', '/accounts', {
      displayName: `${name} ${randomUUID()}`,
      agreementId: agreement.id,
      providerId: provider,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      supplierAccountReference: randomUUID(),
    });
    const sellerId = account.replaceAll(/[^a-z0-9]/gi, '');
    const [created] = await seller().accounts({
      accounts: [{ id: sellerId, bundle: { unit: 'TOKENS_TOTAL', amount: 50_000 } }],
    });
    await ok('PUT', `/accounts/${account}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey: created!.apiKey } },
    });
    const term = await ok('POST', `/accounts/${account}/terms`, {
      startsAt: at(-1),
      endsAt: at(29),
      purchasedAt: at(-1),
      currency: 'USD',
      price: '20',
    });
    await ok('POST', '/quota-definitions', {
      scope: 'ACCOUNT',
      scopeId: account,
      unit: 'TOKENS_TOTAL',
      window: { kind: 'FIXED', renews: false, anchorAt: at(-1), seconds: 86_400 * 365 },
      allowance: '50000',
      supplierKey: 'bundle',
    });
    await ok('POST', '/cost-rates', {
      accountId: account,
      termId: term.id,
      allowance: '1000000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 8_000,
    });
    expect(await ok('POST', `/accounts/${account}/verify`)).toMatchObject({ ok: true });
    await ok('PUT', `/pools/${poolId}/members/${account}`, { weight: 1 });
    await ok('POST', `/accounts/${account}/overage/confirmations`, {
      kind: 'HARD_STOP_ENABLED',
      asOf: t.clock.now().toISOString(),
      reason: 'set on the page of the seller',
    });
    await ok('POST', `/accounts/${account}/transition`, { to: 'ACTIVE', reason: 'ready to serve' });
    return { provider, account, sellerId, key: created!.apiKey };
  };
  for (const [name, terms] of Object.entries(cases) as [Case, object][])
    connections[name] = await connect(name, terms, MODEL!.id);

  // A second model that only API capacity can serve: nothing else could ever answer it in Studio.
  await t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId: API_MODEL!.id, prices: API_MODEL!.suggestedPrices });
  // Its built-in fixture route is off, so the connection made here is the only source.
  const builtIn = await t.db.providerRoute.findMany({
    where: { modelId: API_MODEL!.id, enabled: true },
    select: { id: true },
  });
  switchedOff = builtIn.map(({ id }) => id);
  await t.db.providerRoute.updateMany({
    where: { id: { in: switchedOff } },
    data: { enabled: false },
  });
  const lone = await connect('loneApiOnly', cases.apiOnly, API_MODEL!.id);
  await ok('POST', `/accounts/${lone.account}/routing`, { enabled: true });
}, 120_000);
afterAll(async () => {
  try {
    if (t) {
      await t.db.providerRoute.updateMany({
        where: { id: { in: switchedOff } },
        data: { enabled: true },
      });
      // The connections of this file point at a fixture that is gone after it: none stays a source.
      await t.db.providerRoute.updateMany({
        where: { providerId: { in: made } },
        data: { enabled: false },
      });
      await t.db.gatewayProvider.updateMany({
        where: { id: { in: made } },
        data: { enabled: false },
      });
      await t.db.gatewayRateLimitRule.createMany({ data: rateRules, skipDuplicates: true });
    }
  } finally {
    await t?.app.close();
    await supplier?.close();
  }
});
beforeEach(() => seller().faults({}));

describe('a Studio turn and the agreement behind the capacity', () => {
  it('serves a permitted turn, charges the allowance once and agrees with the seller', async () => {
    await only('apiAndStudio');
    const expenses = await t.db.supplyExpense.count();
    const wallet = async () => (await member.call('GET', '/api/billing/wallet')).body;
    const walletBefore = await wallet();
    const { res, record, before } = await expectServed(member, 'apiAndStudio');

    expect(events(res.payload).some((event) => event.type === 'delta')).toBe(true);
    expect(record.charged).toBeGreaterThan(0n);
    expect(record.supplierCost).toBe(0n);
    expect(await wallet()).toBe(walletBefore);
    const tokens = record.inputTokens + record.cachedInputTokens + record.outputTokens;
    const after = await witness('apiAndStudio');
    expect(BigInt(after.bundle.used) - BigInt(before.bundle.used)).toBe(tokens);
    expect(
      await t.db.supplyCapacityReservation.findMany({ where: { requestId: record.requestId } }),
    ).toMatchObject([
      {
        state: 'SETTLED',
        accountId: connections.apiAndStudio.account,
        providerId: connections.apiAndStudio.provider,
      },
    ]);
    expect(await t.db.supplyExpense.count()).toBe(expenses);
    expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
  });

  it('does not serve Studio from capacity that is sold for the API only', async () => {
    await only('apiOnly');
    // Said before anything is sent: other accounts of this model may serve Studio but are off,
    // so the list says temporarily, and a comparison prices no such model.
    expect(await offered(member)).toMatchObject({ unavailable: 'TEMPORARILY_UNAVAILABLE' });
    const estimate = await member.call('POST', '/api/studio/compare/estimate', {
      models: [MODEL!.id],
      prompt: 'Hello',
    });
    expect(estimate.json()).toMatchObject({
      data: { models: [{ maxCost: null, errorCode: 'NO_ELIGIBLE_ROUTE' }] },
    });
    await expectRefused(member);
    // The same connection does serve the use its agreement names.
    const res = await viaApi();
    expect(res.statusCode, res.body).toBe(200);
    expect((await witness('apiOnly')).accepted).toBe(1);
  });

  it('says that a model sold for the API only is not for Studio, and prices no turn with it', async () => {
    expect(await offered(member, API_MODEL!.id)).toMatchObject({
      unavailable: 'NOT_PERMITTED_HERE',
    });
    const estimate = await member.call('POST', '/api/studio/compare/estimate', {
      models: [API_MODEL!.id],
      prompt: 'Hello',
    });
    expect(estimate.json()).toMatchObject({
      data: { models: [{ maxCost: null, errorCode: 'NO_ELIGIBLE_ROUTE' }] },
    });
  });

  it('serves Studio but not the API from capacity that is sold for Studio only', async () => {
    await only('studioOnly');
    const res = await viaApi();
    expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    expect((await witness('studioOnly')).accepted).toBe(0);
    expect(await offered(member)).not.toHaveProperty('unavailable');
    await expectServed(member, 'studioOnly');
  });

  it('gives a workspace outside the customer scope nothing', async () => {
    await only('restricted');
    expect(await offered(outsider)).toMatchObject({ unavailable: 'TEMPORARILY_UNAVAILABLE' });
    expect(await offered(member)).not.toHaveProperty('unavailable');
    await expectRefused(outsider);
    expect((await witness('restricted')).accepted).toBe(0);
    await expectServed(member, 'restricted');
  });

  it('shows the workspace no seller key, seller address or connection', async () => {
    await only('apiAndStudio');
    const { res, conversationId } = await expectServed(member, 'apiAndStudio');
    const refused = await (async () => {
      await only('apiOnly');
      return expectRefused(member);
    })();

    // The answer is scanned as one text too: a secret could be split over two deltas.
    const answer = events(res.payload)
      .map((event) => (event.type === 'delta' ? event.text : ''))
      .join('');
    const seen: Record<string, string> = {
      answer,
      stream: res.payload + JSON.stringify(res.headers),
      refusal: refused.payload + JSON.stringify(refused.headers),
      storedMessages: rows(await t.db.studioMessage.findMany({ where: { conversationId } })),
      // Without the attempts: those are the operator's record and name the connection by design.
      usageRows: rows(
        await t.db.usageRecord.findMany({ where: { workspaceId: member.workspaceId } }),
      ),
    };
    for (const url of [
      `/api/studio/conversations/${conversationId}`,
      '/api/studio/context',
      '/api/billing/usage',
      '/api/billing/reports/usage?groupBy=model',
      '/api/billing/reports/usage/export?groupBy=model',
      '/api/billing/transactions',
    ]) {
      const answer = await member.call('GET', url);
      expect(answer.statusCode, `${url}: ${answer.body.slice(0, 300)}`).toBe(200);
      seen[url] = answer.payload;
    }
    const secrets = [
      ...Object.values(connections).flatMap(({ key, provider, account, sellerId }) => [
        key,
        provider,
        account,
        sellerId,
      ]),
      supplier.url,
      `127.0.0.1:${PORT}`,
      '/contracted/',
    ];
    for (const [where, body] of Object.entries(seen))
      for (const secret of secrets)
        expect(body.includes(secret), `${secret} in ${where}`).toBe(false);
    // The seller's model name is not a secret and the fixture writes it into its answers, but no
    // record that the workspace reads takes it over from the route.
    for (const url of ['/api/billing/usage', '/api/billing/reports/usage/export?groupBy=model'])
      expect(seen[url]).not.toContain(UPSTREAM);
    expect(seen.usageRows).not.toContain(UPSTREAM);
    for (const { key } of Object.values(connections)) expect(t.logs()).not.toContain(key);
  });
});
