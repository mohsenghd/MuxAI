// Models of the synthetic subscription supplier. Fictional fixtures, like the demo models: they
// describe no real supplier or model. They have no route cost: fixed capacity has a planning rate
// instead, which the economics domain keeps per account.
import type { ModelCapabilities, UnitPrices } from '@muxai/contracts';

export const SYNTHETIC_MODEL_PREFIX = 'synthetic-';

export const SYNTHETIC_PROVIDER = {
  id: 'provider_synthetic',
  name: 'Synthetic subscription supplier (local fixture)',
} as const;

export interface SyntheticModelDefinition {
  id: string;
  displayName: string;
  capabilities: ModelCapabilities;
  contextWindow: number;
  maxOutputTokens: number;
  routeId: string;
  /** nUSD per 1,000,000 tokens, for the seed. */
  suggestedPrices: UnitPrices;
}

const CHAT: ModelCapabilities = {
  streaming: true,
  tools: false,
  structuredOutput: false,
  vision: false,
  embeddings: false,
  image: false,
  audio: false,
  video: false,
};

export const SYNTHETIC_MODELS: readonly SyntheticModelDefinition[] = [
  {
    id: 'synthetic-chat-large',
    displayName: 'Synthetic Chat Large (local synthetic fixture)',
    capabilities: CHAT,
    contextWindow: 64_000,
    maxOutputTokens: 4_096,
    routeId: 'route_synthetic_chat_large',
    suggestedPrices: {
      input: 2_000_000_000n,
      cachedInput: 200_000_000n,
      cacheWrite: 2_500_000_000n,
      output: 8_000_000_000n,
    },
  },
  {
    id: 'synthetic-chat-small',
    displayName: 'Synthetic Chat Small (local synthetic fixture)',
    capabilities: CHAT,
    contextWindow: 32_000,
    maxOutputTokens: 4_096,
    routeId: 'route_synthetic_chat_small',
    suggestedPrices: {
      input: 200_000_000n,
      cachedInput: 20_000_000n,
      cacheWrite: 250_000_000n,
      output: 800_000_000n,
    },
  },
];
