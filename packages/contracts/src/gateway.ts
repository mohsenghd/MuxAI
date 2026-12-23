// Canonical gateway model. Implemented by packages/gateway and the gateway domain (NOVA).
import type { NanoUsd } from './money.ts';
import type { Principal } from './principal.ts';
import type { NormalizedUsage } from './usage.ts';
import type { Funding, RateLimitWindow, UnitPrices } from './billing.ts';
import type { GatewayError } from './errors.ts';

export const PROVIDER_KINDS = [
  'demo',
  'openai',
  'anthropic',
  'gemini',
  'deepseek',
  'xai',
  'mistral',
  'qwen',
  'openrouter',
  'azure_openai',
  'bedrock',
  'vertex',
  'openai_compatible',
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export type CanonicalContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; url?: string; base64?: string; mediaType?: string }
  | { type: 'file'; fileId: string; name?: string; mediaType?: string; text?: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'tool_result'; toolCallId: string; content: string; isError?: boolean };

export interface CanonicalMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | CanonicalContentPart[];
  name?: string;
}

export interface CanonicalTool {
  name: string;
  description?: string;
  /** JSON Schema of the arguments object. */
  parameters: unknown;
  strict?: boolean;
}

export type CanonicalToolChoice = 'auto' | 'none' | 'required' | { name: string };

export type CanonicalResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | { type: 'json_schema'; name?: string; schema: unknown; strict?: boolean };

export interface CanonicalChatRequest {
  /** MuxAI model ID as requested by the customer. Never silently changed. */
  model: string;
  messages: CanonicalMessage[];
  tools?: CanonicalTool[];
  toolChoice?: CanonicalToolChoice;
  responseFormat?: CanonicalResponseFormat;
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  stop?: string[];
  /** Forwarded to upstreams that support them; otherwise reported as ignored. */
  seed?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  parallelToolCalls?: boolean;
  reasoningEffort?: string;
  stream: boolean;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';

export type CanonicalStreamEvent =
  | { type: 'start'; routeId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  /**
   * `charged` is set only by the gateway orchestrator on the event it emits after settlement
   * (the amount billing actually charged for this request); adapters never set it.
   */
  | { type: 'usage'; usage: NormalizedUsage; charged?: NanoUsd }
  | { type: 'finish'; reason: FinishReason }
  | { type: 'error'; error: GatewayError };

export interface CanonicalEmbeddingRequest {
  model: string;
  input: string[];
  dimensions?: number;
}
export interface CanonicalEmbeddingResult {
  embeddings: number[][];
  usage: NormalizedUsage;
}

/** Everything an adapter needs to reach one upstream. Built by the router; never from customer input. */
export interface UpstreamContext {
  providerId: string;
  routeId: string;
  /** Operator-configured base URL (validated against the destination policy). */
  baseUrl: string;
  /** Upstream model identifier for this route. */
  upstreamModel: string;
  /** Decrypted credentials; never logged or returned. */
  credentials: Record<string, string>;
  /** Provider-specific options (API version, region, deployment, project...). */
  options: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  requestId: string;
}

export interface ProviderAdapter {
  readonly kind: ProviderKind;
  /** Adapters always stream internally; a non-streaming response is the collected stream. */
  chat(req: CanonicalChatRequest, ctx: UpstreamContext): AsyncIterable<CanonicalStreamEvent>;
  embed?(req: CanonicalEmbeddingRequest, ctx: UpstreamContext): Promise<CanonicalEmbeddingResult>;
  healthCheck(ctx: UpstreamContext): Promise<{ ok: boolean; latencyMs: number; detail?: string }>;
}

export interface RouteAttempt {
  routeId: string;
  providerId: string;
  upstreamModel: string;
  startedAt: string;
  firstByteMs: number | null;
  totalMs: number;
  result: 'success' | 'error' | 'timeout' | 'rate_limited' | 'aborted';
  /** false when the request never left the gateway. */
  reachedProvider: boolean;
  /** What the provider reported, if anything. */
  usage: NormalizedUsage | null;
  /**
   * Snapshot of the route's landed unit costs (supplier cost + procurement fees) at attempt
   * time, supplied by the router. Billing computes supplier cost from these; the gateway
   * never computes money. `null` = cost unknown -> reconciliation.
   */
  landedUnitCosts: UnitPrices | null;
  costVersionId: string | null;
}

export interface ModelCapabilities {
  streaming: boolean;
  tools: boolean;
  structuredOutput: boolean;
  vision: boolean;
  embeddings: boolean;
  image: boolean;
  audio: boolean;
  video: boolean;
}

/** Customer-facing model description. Never carries supplier, route, cost or margin. */
export interface ModelDescriptor {
  id: string;
  displayName: string;
  capabilities: ModelCapabilities;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  /** The caller's unit prices; `null` when the model is not priced for this workspace. */
  prices: UnitPrices | null;
  /** True when the model is served by the labelled local demo provider. */
  demo: boolean;
}

export interface GatewayCallOptions {
  funding: Funding;
  /** Unique per logical request; idempotency key for billing. */
  requestId: string;
  signal?: AbortSignal;
  surface?: 'studio_chat' | 'studio_playground' | 'studio_compare' | 'studio_assistant' | 'studio_media';
}

/** Used in-process by AI Studio. Runs the full authorize -> route -> settle sequence. */
export interface GatewayClient {
  chat(
    req: CanonicalChatRequest,
    principal: Principal,
    opts: GatewayCallOptions,
  ): AsyncIterable<CanonicalStreamEvent>;
  embed(
    req: CanonicalEmbeddingRequest,
    principal: Principal,
    opts: GatewayCallOptions,
  ): Promise<CanonicalEmbeddingResult>;
  listModels(principal: Principal): Promise<ModelDescriptor[]>;
  estimate(req: CanonicalChatRequest, principal: Principal, funding: Funding): Promise<NanoUsd>;
}

export type RateLimitScope = 'workspace' | 'member' | 'api_key' | 'model' | 'plan';

export type RateLimitDecision =
  | { allowed: true }
  | {
      allowed: false;
      scope: RateLimitScope;
      window: RateLimitWindow;
      metric: 'requests' | 'tokens';
      current: number;
      limit: number;
      /** ISO timestamp. */
      resetAt: string;
      retryAfterSeconds: number;
    };

export interface RateLimitPort {
  /** Atomic check-and-count across every applicable scope and window. */
  check(
    principal: Principal,
    modelId: string,
    cost: { requests: number; tokens: number },
  ): Promise<RateLimitDecision>;
}
