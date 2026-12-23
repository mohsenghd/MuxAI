import { DEMO_MODELS } from '@muxai/gateway';
import { describe, expect, it } from 'vitest';
import { ADAPTERS } from '../../src/domains/gateway/adapters.provider.ts';
import { API_KEY, startHarness } from './harness.ts';

const auth = { authorization: `Bearer ${API_KEY}` };

describe('demo catalog', () => {
  it('is created once and keeps operator changes across restarts', async () => {
    const first = await startHarness();
    await first.prisma.aiModel.update({
      where: { id: 'muxai-demo-small' },
      data: { enabled: false },
    });
    // As a database of an earlier build has it.
    await first.prisma.aiModel.update({
      where: { id: 'muxai-demo-large' },
      data: { capabilities: { streaming: true } },
    });
    await first.app.close();

    const second = await startHarness({ keepData: true });
    expect(await second.prisma.aiModel.count()).toBe(DEMO_MODELS.length);
    expect(await second.prisma.routeCostVersion.count()).toBe(DEMO_MODELS.length);
    expect((await second.chat({ model: 'muxai-demo-small' })).statusCode).toBe(404);
    const large = await second.prisma.aiModel.findUnique({ where: { id: 'muxai-demo-large' } });
    expect(large?.capabilities).toMatchObject({ tools: true, vision: true });
    const models = await second.prisma.aiModel.findMany();
    expect(models.every((m) => m.demo && m.displayName.includes('local demo fixture'))).toBe(true);
    await second.app.close();
  });
});

describe('LIVE mode', () => {
  it('creates no demo data', async () => {
    const live = await startHarness({ mode: 'live' });
    expect(await live.prisma.gatewayProvider.count()).toBe(0);
    expect(await live.prisma.aiModel.count()).toBe(0);
    await live.app.close();
  });

  it('cannot reach the demo provider even when demo rows are left in the database', async () => {
    await (await startHarness()).app.close();
    const live = await startHarness({ mode: 'live', keepData: true });
    expect(await live.prisma.aiModel.count()).toBe(DEMO_MODELS.length);
    expect(live.app.get<Map<string, unknown>>(ADAPTERS).has('demo')).toBe(false);
    expect(
      (await live.app.inject({ method: 'GET', url: '/v1/models', headers: auth })).json(),
    ).toEqual({ object: 'list', data: [] });
    expect((await live.chat({})).statusCode).toBe(404);

    // A non-demo model that was mapped to the demo provider is not served by it either.
    await live.prisma.aiModel.create({
      data: { id: 'real', displayName: 'Real', capabilities: { streaming: true }, enabled: true },
    });
    await live.prisma.providerRoute.create({
      data: { modelId: 'real', providerId: 'provider_demo', upstreamModel: 'x' },
    });
    const res = await live.chat({ model: 'real' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    expect(live.billing.authorized).toHaveLength(0);
    await live.app.close();
  });

  it('reports a provider without credentials as not configured without holding credit', async () => {
    const live = await startHarness({ mode: 'live' });
    await live.prisma.gatewayProvider.create({
      data: {
        id: 'p',
        kind: 'openai_compatible',
        name: 'p',
        baseUrl: 'https://provider.invalid/v1',
        enabled: true,
      },
    });
    await live.prisma.aiModel.create({
      data: { id: 'real', displayName: 'Real', capabilities: { streaming: true }, enabled: true },
    });
    await live.prisma.providerRoute.create({
      data: { modelId: 'real', providerId: 'p', upstreamModel: 'x' },
    });
    const res = await live.chat({ model: 'real' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'provider_not_configured' } });
    expect(live.billing.authorized).toHaveLength(0);
    expect(live.billing.settled).toHaveLength(0);
    await live.app.close();
  });
});
