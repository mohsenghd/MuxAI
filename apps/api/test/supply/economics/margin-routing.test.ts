// Test 11 — margin protection in the whole product: real inventory, router, capacity and billing in
// front of the synthetic supplier.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EVENT_BUS,
  supplyProcurementPlanSchema,
  type DomainEvent,
  type EventBus,
  type SessionPrincipal,
  type SupplyAccountEconomicsDto,
  type SupplyMarginBreachesDto,
  type SupplyProcurementPlanDto,
  type SupplyUsageDto,
} from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type SyntheticSupplier,
} from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
import { ApiKeyService } from '../../../src/domains/identity/api-keys/api-key.service.ts';
import { ProcurementReconciliationService } from '../../../src/domains/supply/economics/procurement-reconciliation.service.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { BASE, DAY } from './harness.ts';

describe('Test 11: the running product', () => {
  const TOKEN = 'margin-suite-control-token';
  const [LARGE] = SYNTHETIC_MODELS;
  const MODEL = LARGE!.id;
  const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
  let supplier: SyntheticSupplier;
  let t: TestApp;
  let client: SessionClient;
  let workspaceId: string;
  let apiKey: string;
  let providerId: string;
  const events: Extract<DomainEvent, { type: 'supply.margin_breach' }>[] = [];

  async function ok<R = { id: string; version: number }>(
    method: 'POST' | 'PUT' | 'GET',
    path: string,
    body?: object,
  ): Promise<R> {
    const res = await client.request(method, `${BASE}${path}`, body);
    expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
    return res.json<{ data: R }>().data;
  }

  beforeAll(async () => {
    supplier = await startSyntheticSupplier({ port: 0, controlToken: TOKEN });
    t = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: supplier.url } });
    t.app.get<EventBus>(EVENT_BUS).subscribe('supply.margin_breach', (e) => void events.push(e));
    client = await login(t, await createUser(t, { isPlatformOperator: true }));
    ({ providerId } = await t.app.get(SyntheticCatalogService).ensure());
    await t.db.gatewayRateLimitRule.deleteMany();
    await t.app
      .get(PricingService)
      .publishPublicPrice(null, { modelId: MODEL, prices: LARGE!.suggestedPrices });
    const user = await createUser(t);
    workspaceId = await createWorkspaceWith(t, user);
    const admin: SessionPrincipal = {
      kind: 'session',
      userId: user.userId,
      sessionId: 'test',
      workspaceId,
      role: 'ADMIN',
      isPlatformOperator: false,
      workspaceIsReseller: false,
    };
    const payments = t.app.get(PaymentsService);
    const payment = await payments.create(admin, { purpose: 'TOPUP', amountToman: '30000000' });
    await payments.submit(admin, payment.id, `ref-${randomUUID()}`);
    await payments.approve({ ...admin, isPlatformOperator: true }, payment.id);
    apiKey = (await t.app.get(ApiKeyService).create(workspaceId, admin, { name: 'k' })).secret;
  });
  afterAll(async () => {
    await t.app.close();
    await supplier.close();
  });

  const chat = () =>
    t.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { model: MODEL, max_tokens: 60, messages: [{ role: 'user', content: 'Hello' }] },
    });
  const card = (accountId: string, termId: string, targetUtilizationBps: number) =>
    ok('POST', '/cost-rates', {
      accountId,
      termId,
      allowance: '1000000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps,
    });

  async function agreed() {
    const { id: supplierId } = await ok('POST', '/suppliers', {
      name: `Margin ${randomUUID()}`,
      billingCurrency: 'USD',
    });
    const { id: poolId } = await ok('POST', '/pools', {
      name: `Margin ${randomUUID()}`,
      authorizedWorkspaceIds: [workspaceId],
    });
    const { id: agreementId, version } = await ok('POST', '/agreements', {
      supplierId,
      name: 'Margin',
      validFrom: at(-1),
      apiDistributionAllowed: true,
      studioUseAllowed: true,
      capacitySharing: 'UNRESTRICTED',
      customerScope: 'ANY',
    });
    await ok('POST', `/agreements/${agreementId}/submit`);
    await ok('POST', `/agreements/${agreementId}/approve`, {
      version,
      documentRef: 'DOC-1',
      attestation: 'I read the signed contract and it covers this use.',
    });
    return { supplierId, poolId, agreementId };
  }

  async function account(agreementId: string, poolId: string, spec: { estimatedOnly?: true } = {}) {
    const { id: accountId } = await ok('POST', '/accounts', {
      displayName: `Margin ${randomUUID()}`,
      agreementId,
      providerId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
    });
    const [created] = await syntheticControl(supplier.url, TOKEN).accounts({
      accounts: [{ id: accountId.replaceAll(/[^a-z0-9]/gi, ''), ...spec }],
    });
    await ok('PUT', `/accounts/${accountId}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey: created!.apiKey } },
    });
    const term = await ok('POST', `/accounts/${accountId}/terms`, {
      startsAt: at(-1),
      endsAt: at(29),
      purchasedAt: at(-1),
      currency: 'USD',
      price: '20',
    });
    await ok('POST', '/quota-definitions', {
      scope: 'ACCOUNT',
      scopeId: accountId,
      unit: 'REQUESTS',
      window: { kind: 'FIXED', seconds: 86_400 },
      allowance: '100',
    });
    await card(accountId, term.id, 8_000); // $0.025 per 1M tokens
    await ok('POST', `/accounts/${accountId}/verify`);
    await ok('PUT', `/pools/${poolId}/members/${accountId}`, { weight: 1 });
    await ok('POST', `/accounts/${accountId}/transition`, { to: 'ACTIVE', reason: 'ready' });
    await ok('POST', `/accounts/${accountId}/routing`, { enabled: true });
    return { id: accountId, termId: term.id };
  }

  it('stops using a source as soon as its cost breaks the margin', async () => {
    const { supplierId, poolId, agreementId } = await agreed();
    const accounts = [await account(agreementId, poolId), await account(agreementId, poolId)];
    const [first, second] = accounts as [(typeof accounts)[number], (typeof accounts)[number]];

    const servedBy = async (requests: number) => {
      const used = new Set<string | null>();
      for (let i = 0; i < requests; i += 1) {
        const res = await chat();
        expect(res.statusCode, res.body).toBe(200);
        const requestId = String(res.headers['x-request-id']);
        const attempts = await t.db.gatewayAttempt.findMany({ where: { requestId } });
        for (const attempt of attempts) used.add(attempt.supplyAccountId);
      }
      return used;
    };
    expect(await servedBy(4)).toEqual(new Set([first.id, second.id]));
    const history = () =>
      t.db.usageRecord.findMany({
        where: { workspaceId },
        include: { attempts: true },
        orderBy: { createdAt: 'asc' },
      });
    const charged = await history();
    const book = await t.db.supplyExpense.findMany({ orderBy: { id: 'asc' } });

    // The first account is now expected to be used 0.01 %: $20 per 1M tokens.
    await card(first.id, first.termId, 1);
    // Other suites of this database may have priced further models of the provider.
    const ofModel = <T extends { modelId: string }>(found: T[]) =>
      found.filter(({ modelId }) => modelId === MODEL);
    const own = async (accountId: string) =>
      ofModel(
        (await ok<SupplyMarginBreachesDto>('GET', `/margin/breaches?accountId=${accountId}`))
          .breaches,
      );
    expect(await own(first.id)).toMatchObject([
      { accountId: first.id, modelId: MODEL, agreementId, supplierId },
    ]);
    expect(await own(second.id)).toEqual([]);
    expect(ofModel(events)).toMatchObject([{ accountId: first.id, modelId: MODEL }]);
    expect(await servedBy(4)).toEqual(new Set([second.id]));

    // With both in breach nothing is sold at a loss, and the customer learns no reason.
    await card(second.id, second.termId, 1);
    const refused = await chat();
    expect(refused.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    expect(refused.body).not.toMatch(/margin|cost|account/i);
    expect(t.logs()).toContain(`${second.id}=margin`);

    const after = await history();
    expect(after.slice(0, charged.length)).toEqual(charged);
    expect(after).toHaveLength(8);
    expect(await t.db.supplyExpense.findMany({ orderBy: { id: 'asc' } })).toEqual(book);
    expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
    expect(await t.app.get(ProcurementReconciliationService).findDifferences()).toEqual([]);

    // The real capacity engine answers the economics and the overview.
    const economics = await ok<{ capacity: object }>('GET', `/accounts/${second.id}/economics`);
    expect(economics.capacity).toMatchObject({ governing: { unit: 'REQUESTS', allowance: '100' } });
    expect(await ok('GET', '/overview')).toMatchObject({ capacity: { byUnit: expect.any(Array) } });
    const plan = supplyProcurementPlanSchema
      .strict()
      .parse(await ok<SupplyProcurementPlanDto>('GET', '/procurement/plan'));
    const measured = plan.groups.flatMap((g) => g.recommendation.inputs.reliability.accounts);
    const ofBoth = measured.filter(({ accountId }) => [first.id, second.id].includes(accountId));
    expect(ofBoth.map(({ errorRateBps }) => errorRateBps)).toEqual([0, 0]);
    expect(ofBoth.reduce((sum, { attempts }) => sum + attempts, 0)).toBe(8); // every request served
    expect(await ok('GET', '/economics/summary?groupBy=pool')).toMatchObject({ groupBy: 'pool' });
  });

  // One settlement writes both: billing's usage of the attempt and the engine's usage event.
  it('counts the same tokens as the capacity engine, reported by the supplier or estimated', async () => {
    const { poolId, agreementId } = await agreed();
    const reported = await account(agreementId, poolId);
    const silent = await account(agreementId, poolId, { estimatedOnly: true });
    for (let i = 0; i < 6; i += 1) {
      const res = await chat();
      expect(res.statusCode, res.body).toBe(200);
    }
    const { rows } = await ok<SupplyUsageDto>('GET', `/usage?groupBy=account&from=${at(-1)}`);
    for (const [{ id }, usageSource, confidence] of [
      [reported, 'MEASURED', 'HIGH'],
      [silent, 'ESTIMATED', 'LOW'],
    ] as const) {
      const engine = rows.find((row) => row.key === id);
      const { actual } = await ok<SupplyAccountEconomicsDto>('GET', `/accounts/${id}/economics`);
      expect(BigInt(actual.consumedTokens), usageSource).toBeGreaterThan(0n);
      expect(actual).toMatchObject({ usageSource, confidence, unknownUsageAttempts: 0 });
      expect(engine).toMatchObject({ usageSource, confidence, unknownUsageAttempts: '0' });
      const counted = BigInt(engine?.inputTokens ?? 0) + BigInt(engine?.outputTokens ?? 0);
      expect(actual.consumedTokens, usageSource).toBe(counted.toString());
    }
  });
});
