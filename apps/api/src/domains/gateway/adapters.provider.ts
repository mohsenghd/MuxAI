import type { Env } from '@muxai/config';
import type { ProviderAdapter, ProviderKind } from '@muxai/contracts';
import {
  createAnthropicAdapter,
  createDemoAdapter,
  createGeminiAdapter,
  createOpenAiCompatibleAdapter,
  type AdapterRegistry,
} from '@muxai/gateway';

const OPENAI_COMPATIBLE = [
  'openai',
  'deepseek',
  'xai',
  'mistral',
  'qwen',
  'openrouter',
  'openai_compatible',
] as const satisfies ProviderKind[];

export const ADAPTERS = Symbol.for('muxai.gateway.Adapters');

/** The demo adapter does not exist in LIVE mode, so no route can reach it whatever the data says. */
export function createAdapterRegistry(env: Pick<Env, 'MUXAI_MODE'>): AdapterRegistry {
  const mode = env.MUXAI_MODE;
  const adapters: ProviderAdapter[] = [
    ...OPENAI_COMPATIBLE.map((kind) => createOpenAiCompatibleAdapter({ mode, kind })),
    createAnthropicAdapter({ mode }),
    createGeminiAdapter({ mode }),
  ];
  if (env.MUXAI_MODE === 'demo') adapters.push(createDemoAdapter());
  return new Map<ProviderKind, ProviderAdapter>(adapters.map((adapter) => [adapter.kind, adapter]));
}
