import type {
  CanonicalChatRequest,
  CanonicalStreamEvent,
  ModelCapabilities,
  UnitPrices,
} from '@muxai/contracts';
import type { RouteCandidate } from '../src/index.ts';

export const CAPABILITIES: ModelCapabilities = {
  streaming: true,
  tools: true,
  structuredOutput: true,
  vision: false,
  embeddings: false,
  image: false,
  audio: false,
  video: false,
};

export const COSTS: UnitPrices = { input: 100n, cachedInput: 10n, cacheWrite: 125n, output: 400n };

export function request(
  text = 'Hello',
  extra: Partial<CanonicalChatRequest> = {},
): CanonicalChatRequest {
  return { model: 'm', messages: [{ role: 'user', content: text }], stream: true, ...extra };
}

export function route(routeId: string, extra: Partial<RouteCandidate> = {}): RouteCandidate {
  return {
    routeId,
    providerId: `provider-${routeId}`,
    providerKind: 'demo',
    upstreamModel: `upstream-${routeId}`,
    baseUrl: 'demo://local',
    credentials: {},
    options: {},
    priority: 100,
    enabled: true,
    healthy: true,
    capabilities: CAPABILITIES,
    contextWindow: null,
    maxConcurrency: null,
    firstContentTimeoutMs: 2_000,
    idleTimeoutMs: 2_000,
    totalTimeoutMs: 5_000,
    landedUnitCosts: COSTS,
    costVersionId: `cost-${routeId}`,
    ...extra,
  };
}

export async function drain(
  events: AsyncIterable<CanonicalStreamEvent>,
): Promise<CanonicalStreamEvent[]> {
  const out: CanonicalStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

export function textOf(events: CanonicalStreamEvent[]): string {
  return events.map((e) => (e.type === 'text_delta' ? e.text : '')).join('');
}
