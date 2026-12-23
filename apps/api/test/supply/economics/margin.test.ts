// Test 11 — margin protection: which sources a new cost rate puts above which prices. The refusal by
// the running router is in margin-routing.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  supplyMarginBreachesSchema,
  type RouteCost,
  type SupplyMarginBreachesDto,
} from '@muxai/contracts';
import { call, expectReconciled, id, operator, pricedModel, USD } from '../../billing/harness.ts';
import {
  BASE,
  fixed,
  fundedWorkspace,
  read,
  serveOn,
  startSupplyHarness,
  term120,
  uniform,
  type SupplyHarness,
} from './harness.ts';

describe('breaches', () => {
  let h: SupplyHarness;
  beforeAll(async () => {
    h = await startSupplyHarness();
  });
  afterAll(async () => {
    expect(await h.procurement.findDifferences()).toEqual([]);
    await expectReconciled(h);
    await h.close();
  });
  const announced = () => h.fakes.events.filter((e) => e.type === 'supply.margin_breach');
  const breaches = async (query: string) =>
    supplyMarginBreachesSchema
      .strict()
      .parse(await read<SupplyMarginBreachesDto>(h, `/margin/breaches${query}`)).breaches;

  it('lists account, model, agreement, routes and prices, and announces each once', async () => {
    const { account, termId } = await term120(h);
    const other = await term120(h);
    // $3 and $30 per 1M tokens; at a 40 % target the capacity may cost $1.80 and $18.
    const [cheap, dear] = [
      await pricedModel(h, uniform(3n * USD)),
      await pricedModel(h, uniform(30n * USD)),
    ];
    for (const modelId of [cheap, dear]) {
      await h.pricing.setModelMargin(operator, modelId, 4_000);
      h.fakes.routeCosts.push(
        ...([
          { routeId: `cap_${modelId}`, modelId, landedUnitCosts: null, providerId: 'provider_1' },
          { routeId: `far_${modelId}`, modelId, landedUnitCosts: null, providerId: 'provider_9' },
          {
            routeId: `api_${modelId}`,
            modelId,
            landedUnitCosts: uniform(1n),
            providerId: 'provider_1',
          },
        ] as unknown as RouteCost[]),
      );
    }
    // One customer pays $2 for the cheap model: at most $1.20.
    const reseller = id('ws');
    await h.pricing.publish(
      operator,
      { scope: 'WORKSPACE', workspaceId: reseller },
      { modelId: cheap, prices: uniform(2n * USD), overrideMinimumPrice: true },
    );
    const publish = (targetUtilizationBps: number, over: object = {}) =>
      call<{ id: string }[]>(h, operator, 'POST', `${BASE}/cost-rates`, {
        accountId: account.id,
        termId,
        allowance: '200000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps,
        ...over,
      });
    const query = `?accountId=${account.id}`;

    await publish(6_000); // $120 / 120M = $1.00
    expect(await breaches(query)).toEqual([]);
    const ws = await fundedWorkspace(h, 1_000);
    const planningUnitCosts = uniform(USD);
    const attempts = [fixed(account.id, { planningUnitCosts })];
    const served = await serveOn(h, { ws, model: cheap, usdCents: 100, attempts });

    await publish(4_000); // $1.50: only the negotiated price is broken
    const [first, ...none] = await breaches(query);
    expect(none).toEqual([]);
    expect(first).toMatchObject({
      accountId: account.id,
      accountName: account.displayName,
      modelId: cheap,
      agreementId: account.agreementId,
      supplierId: account.supplierId,
      routeIds: [`cap_${cheap}`],
      prices: [{ scope: 'WORKSPACE', workspaceId: reseller, targetMarginBps: 4_000 }],
    });
    const dimensions = ['input', 'cachedInput', 'cacheWrite', 'output'].map((dimension) => ({
      dimension,
      unitCost: '1.500000000',
      maximumUnitCost: '1.200000000',
    }));
    expect(first?.prices[0]?.dimensions).toEqual(dimensions);
    expect(announced()).toEqual([
      {
        type: 'supply.margin_breach',
        accountId: account.id,
        modelId: cheap,
        costRateId: first?.costRateId,
        occurredAt: expect.any(String),
      },
    ]);

    // A usage fee counts as much as the fixed price: $1.50 + $0.31 is above $1.80.
    const fee = { input: '0.31', cachedInput: '0', cacheWrite: '0', output: '0' };
    await publish(4_000, { incrementalUnitCosts: fee });
    const scopes = (await breaches(query))[0]?.prices.map((price) => price.scope).sort();
    expect(scopes).toEqual(['PUBLIC', 'WORKSPACE']);
    expect(announced()).toHaveLength(1); // it was in breach before

    await publish(300); // $20: every model
    expect((await breaches(query)).map((b) => b.modelId).sort()).toEqual([cheap, dear].sort());
    expect((await breaches(`${query}&modelId=${dear}`)).map((b) => b.modelId)).toEqual([dear]);
    expect(announced().map((event) => (event as { modelId: string }).modelId)).toEqual([
      cheap,
      dear,
    ]);
    expect(await breaches(`?accountId=${other.account.id}`)).toEqual([]); // no rate, no breach

    // What was charged stays as it was.
    expect(
      await h.prisma.usageRecord.findUniqueOrThrow({
        where: { id: served.id },
        include: { attempts: { orderBy: { position: 'asc' } } },
      }),
    ).toEqual(served);
    account.archivedAt = new Date().toISOString();
    expect(await breaches(query)).toEqual([]);
  });

  it('warns inside the configured margin before the router refuses, and only then', async () => {
    const { account, termId } = await term120(h);
    const modelId = await pricedModel(h, uniform(2n * USD));
    await h.pricing.setModelMargin(operator, modelId, 4_000); // capacity may cost $1.20
    h.fakes.routeCosts.push({ routeId: `cap_${modelId}`, modelId, landedUnitCosts: null });
    const publish = async (targetUtilizationBps: number) => {
      const response = await call(h, operator, 'POST', `${BASE}/cost-rates`, {
        accountId: account.id,
        termId,
        allowance: '200000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps,
      });
      expect(response.status, response.body).toBe(201);
    };
    const events = () =>
      announced().flatMap((e) =>
        e.type === 'supply.margin_breach' && e.modelId === modelId ? [e.severity ?? 'BREACH'] : [],
      );
    const list = async () =>
      supplyMarginBreachesSchema.parse(
        await read<SupplyMarginBreachesDto>(
          h,
          `/margin/breaches?accountId=${account.id}&modelId=${modelId}`,
        ),
      );
    const settings = (marginWarningBps: number) =>
      call(h, operator, 'PATCH', '/api/admin/billing/settings', { alerts: { marginWarningBps } });

    await publish(6_000); // $1.00, a margin of 50 %
    expect(events()).toEqual([]);
    expect(await list()).toMatchObject({ breaches: [], warnings: [] });

    await settings(1_500); // warn below 55 %: above $0.90
    try {
      expect(events()).toEqual(['WARNING']); // the price is in the margin from now on
      const { breaches: none, warnings } = await list();
      expect(none).toEqual([]);
      expect(warnings?.[0]?.prices[0]).toMatchObject({
        targetMarginBps: 4_000,
        dimensions: [
          { unitCost: '1.000000000', maximumUnitCost: '0.900000000' },
          ...Array.from({ length: 3 }, () => expect.anything()),
        ],
      });
      await publish(7_500); // $0.80: a margin of 60 %
      expect(await list()).toMatchObject({ breaches: [], warnings: [] });
      expect(events()).toEqual(['WARNING']);
      await publish(6_000);
      expect(events()).toEqual(['WARNING', 'WARNING']);
      await publish(5_900); // still inside
      expect(events()).toEqual(['WARNING', 'WARNING']);
      await publish(4_000); // $1.50
      expect(events()).toEqual(['WARNING', 'WARNING', 'BREACH']);
      expect(await list()).toMatchObject({ breaches: [{ modelId }], warnings: [] });
      await publish(6_000); // better than before: nothing to announce
      expect(events()).toEqual(['WARNING', 'WARNING', 'BREACH']);
    } finally {
      await settings(0);
    }
    expect(await list()).toMatchObject({ breaches: [], warnings: [] });
  });

  it('does not claim to know the routes when the gateway does not say', async () => {
    const { account, termId } = await term120(h);
    const modelId = await pricedModel(h);
    h.fakes.routeCosts.push({ routeId: 'r', modelId, landedUnitCosts: null });
    await call(h, operator, 'POST', `${BASE}/cost-rates`, {
      accountId: account.id,
      termId,
      allowance: '1000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 10_000,
    });
    const found = await breaches(`?accountId=${account.id}&modelId=${modelId}`);
    expect(found).toMatchObject([{ modelId, routeIds: null }]);
  });
});
