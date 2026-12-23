import type { Env } from '@muxai/config';
import type { ProviderAdapter, ProviderKind } from '@muxai/contracts';
import {
  createAnthropicAdapter,
  createBedrockAdapter,
  createDemoAdapter,
  createGeminiAdapter,
  createOpenAiCompatibleAdapter,
  createSyntheticSubscriptionAdapter,
  createVertexAdapter,
  type AdapterRegistry,
} from '@muxai/gateway';

const OPENAI_COMPATIBLE = [
  'openai',
  'deepseek',
  'xai',
  'mistral',
  'qwen',
  'openrouter',
  'azure_openai',
  'openai_compatible',
] as const satisfies ProviderKind[];

export const ADAPTERS = Symbol.for('muxai.gateway.Adapters');

/**
 * The demo adapter and the synthetic supplier do not exist in LIVE mode, so no route can reach them
 * whatever the data says.
 */
export function createAdapterRegistry(env: Pick<Env, 'MUXAI_MODE'>): AdapterRegistry {
  const mode = env.MUXAI_MODE;
  const adapters: ProviderAdapter[] = [
    ...OPENAI_COMPATIBLE.map((kind) => createOpenAiCompatibleAdapter({ mode, kind })),
    createAnthropicAdapter({ mode }),
    createGeminiAdapter({ mode }),
    createBedrockAdapter({ mode }),
    createVertexAdapter({ mode }),
  ];
  if (env.MUXAI_MODE === 'demo') {
    adapters.push(createDemoAdapter(), createSyntheticSubscriptionAdapter({ mode }));
  }
  return new Map<ProviderKind, ProviderAdapter>(adapters.map((adapter) => [adapter.kind, adapter]));
}
