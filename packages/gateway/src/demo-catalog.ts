// Labelled local demonstration models. The costs and prices below are fictional fixtures: they
// describe no real supplier or model. The seed publishes `suggestedPrices` through the billing
// domain's pricing service; the gateway domain stores only the routes and landed costs.
import type { ModelCapabilities, UnitPrices } from '@muxai/contracts';

export interface DemoModelDefinition {
  id: string;
  displayName: string;
  kind: 'CHAT' | 'EMBEDDING';
  capabilities: ModelCapabilities;
  contextWindow: number;
  maxOutputTokens: number | null;
  upstreamModel: string;
  routeId: string;
  costVersionId: string;
  /** nUSD per 1,000,000 tokens. */
  landedUnitCosts: UnitPrices;
  /** nUSD per 1,000,000 tokens; 50 % gross margin over the landed cost in every dimension. */
  suggestedPrices: UnitPrices;
}

export const DEMO_PROVIDER = {
  id: 'provider_demo',
  name: 'Local demo provider',
  /** Identifier only: the demo adapter never opens a connection. */
  baseUrl: 'demo://local',
} as const;

const NO_CAPABILITIES: ModelCapabilities = {
  streaming: false,
  tools: false,
  structuredOutput: false,
  vision: false,
  embeddings: false,
  image: false,
  audio: false,
  video: false,
};
const CHAT: ModelCapabilities = {
  ...NO_CAPABILITIES,
  streaming: true,
  tools: true,
  structuredOutput: true,
};

export const DEMO_MODELS: readonly DemoModelDefinition[] = [
  {
    id: 'muxai-demo-large',
    displayName: 'MuxAI Demo Large (local demo fixture)',
    kind: 'CHAT',
    capabilities: CHAT,
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    upstreamModel: 'demo-large',
    routeId: 'route_demo_large',
    costVersionId: 'cost_demo_large_v1',
    landedUnitCosts: {
      input: 1_000_000_000n,
      cachedInput: 100_000_000n,
      cacheWrite: 1_250_000_000n,
      output: 4_000_000_000n,
    },
    suggestedPrices: {
      input: 2_000_000_000n,
      cachedInput: 200_000_000n,
      cacheWrite: 2_500_000_000n,
      output: 8_000_000_000n,
    },
  },
  {
    id: 'muxai-demo-small',
    displayName: 'MuxAI Demo Small (local demo fixture)',
    kind: 'CHAT',
    capabilities: CHAT,
    contextWindow: 32_000,
    maxOutputTokens: 4_096,
    upstreamModel: 'demo-small',
    routeId: 'route_demo_small',
    costVersionId: 'cost_demo_small_v1',
    landedUnitCosts: {
      input: 100_000_000n,
      cachedInput: 10_000_000n,
      cacheWrite: 125_000_000n,
      output: 400_000_000n,
    },
    suggestedPrices: {
      input: 200_000_000n,
      cachedInput: 20_000_000n,
      cacheWrite: 250_000_000n,
      output: 800_000_000n,
    },
  },
  {
    id: 'muxai-demo-embed',
    displayName: 'MuxAI Demo Embed (local demo fixture)',
    kind: 'EMBEDDING',
    capabilities: { ...NO_CAPABILITIES, embeddings: true },
    contextWindow: 8_192,
    maxOutputTokens: null,
    upstreamModel: 'demo-embed',
    routeId: 'route_demo_embed',
    costVersionId: 'cost_demo_embed_v1',
    landedUnitCosts: { input: 10_000_000n, cachedInput: 0n, cacheWrite: 0n, output: 0n },
    suggestedPrices: { input: 20_000_000n, cachedInput: 0n, cacheWrite: 0n, output: 0n },
  },
];
