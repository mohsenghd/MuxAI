// Labelled local demonstration models. The costs and prices below are fictional fixtures: they
// describe no real supplier or model. The seed publishes `suggestedPrices` through the billing
// domain's pricing service; the gateway domain stores only the routes and landed costs.
import type { MediaSupport, ModelCapabilities, UnitPrices } from '@muxai/contracts';

export interface DemoModelDefinition {
  id: string;
  displayName: string;
  kind: 'CHAT' | 'EMBEDDING' | 'IMAGE' | 'AUDIO' | 'VIDEO';
  capabilities: ModelCapabilities;
  contextWindow: number | null;
  media?: MediaSupport;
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

const NO_TOKENS = { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };

export const DEMO_MODELS: readonly DemoModelDefinition[] = [
  {
    id: 'muxai-demo-large',
    displayName: 'MuxAI Demo Large (local demo fixture)',
    kind: 'CHAT',
    // Accepts images, counts them and says that nobody looked at them.
    capabilities: { ...CHAT, vision: true },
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
  {
    id: 'muxai-demo-image',
    displayName: 'MuxAI Demo Image (local demo fixture)',
    kind: 'IMAGE',
    capabilities: { ...NO_CAPABILITIES, image: true },
    contextWindow: null,
    maxOutputTokens: null,
    media: {
      operations: ['image'],
      imageEdit: true,
      sizes: ['512x512', '1024x1024', '1024x576', '576x1024'],
      maxCount: 4,
    },
    upstreamModel: 'demo-image',
    routeId: 'route_demo_image',
    costVersionId: 'cost_demo_image_v1',
    landedUnitCosts: { ...NO_TOKENS, perImage: 10000000n },
    suggestedPrices: { ...NO_TOKENS, perImage: 20000000n },
  },
  {
    id: 'muxai-demo-speech',
    displayName: 'MuxAI Demo Speech (local demo fixture)',
    kind: 'AUDIO',
    capabilities: { ...NO_CAPABILITIES, audio: true },
    contextWindow: null,
    maxOutputTokens: null,
    media: { operations: ['speech'], voices: ['demo-low', 'demo-high'] },
    upstreamModel: 'demo-speech',
    routeId: 'route_demo_speech',
    costVersionId: 'cost_demo_speech_v1',
    landedUnitCosts: { ...NO_TOKENS, perAudioSecond: 100000n },
    suggestedPrices: { ...NO_TOKENS, perAudioSecond: 200000n },
  },
  {
    id: 'muxai-demo-transcribe',
    displayName: 'MuxAI Demo Transcribe (local demo fixture)',
    kind: 'AUDIO',
    capabilities: { ...NO_CAPABILITIES, audio: true },
    contextWindow: null,
    maxOutputTokens: null,
    media: { operations: ['transcription'], maxDurationSeconds: 3_600 },
    upstreamModel: 'demo-transcribe',
    routeId: 'route_demo_transcribe',
    costVersionId: 'cost_demo_transcribe_v1',
    landedUnitCosts: { ...NO_TOKENS, perAudioSecond: 50000n },
    suggestedPrices: { ...NO_TOKENS, perAudioSecond: 100000n },
  },
  {
    id: 'muxai-demo-video',
    displayName: 'MuxAI Demo Video (local demo fixture)',
    kind: 'VIDEO',
    capabilities: { ...NO_CAPABILITIES, video: true },
    contextWindow: null,
    maxOutputTokens: null,
    media: { operations: ['video'], sizes: ['320x192', '192x320'], maxDurationSeconds: 10 },
    upstreamModel: 'demo-video',
    routeId: 'route_demo_video',
    costVersionId: 'cost_demo_video_v1',
    landedUnitCosts: { ...NO_TOKENS, perVideoSecond: 50000000n },
    suggestedPrices: { ...NO_TOKENS, perVideoSecond: 100000000n },
  },
];
