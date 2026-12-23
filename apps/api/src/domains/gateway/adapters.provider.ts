import type { Env } from '@muxai/config';
import type { ProviderAdapter, ProviderKind } from '@muxai/contracts';
import {
  createDemoAdapter,
  createOpenAiCompatibleAdapter,
  type AdapterRegistry,
} from '@muxai/gateway';

export const ADAPTERS = Symbol.for('muxai.gateway.Adapters');

/** The demo adapter does not exist in LIVE mode, so no route can reach it whatever the data says. */
export function createAdapterRegistry(env: Pick<Env, 'MUXAI_MODE'>): AdapterRegistry {
  const adapters: ProviderAdapter[] = [createOpenAiCompatibleAdapter({ mode: env.MUXAI_MODE })];
  if (env.MUXAI_MODE === 'demo') adapters.push(createDemoAdapter());
  return new Map<ProviderKind, ProviderAdapter>(adapters.map((adapter) => [adapter.kind, adapter]));
}
