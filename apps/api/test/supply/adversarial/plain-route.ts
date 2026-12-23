// A model on an ordinary metered provider connection, whose upstream is the synthetic supplier: no
// supply account, no capacity reservation, but a counter that says what arrived.
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import type { World } from './world.ts';

export interface PlainRoute {
  modelId: string;
  /** What the supplier calls the account behind the connection. */
  supplierAccount: string;
  /** For the supply accounts that serve the model first, when it has such a route. */
  capacityProviderId: string | null;
}

/** `capacity`: a subscription connection serves the model as well, and first. */
export async function plainRoute(
  w: World,
  upstream = w.supplier.url,
  { capacity = false } = {},
): Promise<PlainRoute> {
  const admin = async <R>(method: 'POST' | 'PUT' | 'PATCH', path: string, body: object) => {
    const res = await w.operator.request(method, `/api/admin${path}`, body);
    expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
    return res.json<{ data: R }>().data;
  };
  const tag = randomUUID().slice(0, 8);
  const supplierAccount = `plain${tag}`;
  const [created] = await w.control.accounts({ accounts: [{ id: supplierAccount }] });
  const [synthetic] = SYNTHETIC_MODELS;
  const provider = async (name: string, supplyType: string) => {
    const { id } = await admin<{ id: string }>('POST', '/providers', {
      kind: 'openai_compatible',
      name: `${name} ${tag}`,
      baseUrl: `${upstream}/v1`,
      supplyType,
    });
    return id;
  };
  const providerId = await provider('Plain', 'DIRECT_METERED');
  await admin('PUT', `/providers/${providerId}/credentials`, {
    credentials: { apiKey: created!.apiKey },
  });
  await admin('PATCH', `/providers/${providerId}`, { enabled: true });
  const modelId = `vega-${tag}`;
  await admin('POST', '/models', {
    id: modelId,
    displayName: modelId,
    capabilities: synthetic!.capabilities,
    contextWindow: synthetic!.contextWindow,
    maxOutputTokens: synthetic!.maxOutputTokens,
  });
  await w.t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId, prices: synthetic!.suggestedPrices });
  const route = async (connection: string, priority: number) => {
    const { id } = await admin<{ id: string }>('POST', '/routes', {
      modelId,
      providerId: connection,
      upstreamModel: synthetic!.id,
      priority,
    });
    return id;
  };
  const capacityProviderId = capacity ? await provider('Capacity', 'SUBSCRIPTION_CAPACITY') : null;
  if (capacityProviderId) {
    await admin('PATCH', `/providers/${capacityProviderId}`, { enabled: true });
    await admin('PATCH', `/routes/${await route(capacityProviderId, 1)}`, { enabled: true });
  }
  const routeId = await route(providerId, 50);
  await admin('POST', `/routes/${routeId}/costs`, {
    supplierPrices: { input: '0.1', cachedInput: '0.1', cacheWrite: '0.1', output: '0.1' },
  });
  await admin('PATCH', `/routes/${routeId}`, { enabled: true });
  await admin('PATCH', `/models/${modelId}`, { enabled: true });
  return { modelId, supplierAccount, capacityProviderId };
}
