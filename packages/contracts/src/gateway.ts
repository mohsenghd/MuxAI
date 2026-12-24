// Canonical gateway model. Implemented by packages/gateway and the gateway domain (NOVA).
import type { NanoUsd } from './money.ts';
import type { Principal } from './principal.ts';
import type { NormalizedUsage } from './usage.ts';
import type { Funding, RateLimitWindow, UnitPrices } from './billing.ts';
import type { GatewayError } from './errors.ts';
import type { CapacityOverage, CostBasis, SupplyFailureClass, SupplySurface } from './supply.ts';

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
  /** Z.ai general API (GLM), metered, ordinary Providers path (Phase 3). */
  'zai',
  /** Moonshot / Kimi Platform API, metered, ordinary Providers path (Phase 3). */
  'moonshot',
  /**
   * A capacity connection described by a supplier profile (supply-profiles.ts). Supply only: it is
   * created through Admin > Supply, never through Providers, and always needs an agreement.
   */
  'contracted_supplier',
  /** Local synthetic subscription supplier (tests and demo mode only; never registered in live mode). */
  'synthetic_subscription',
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
  /** Collected from the customer. Set by GatewayClient.embed once settlement is confirmed; adapters leave it out. */
  charged?: NanoUsd;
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

// ---------- Media (image, speech, transcription, video) ----------
// Usage and prices reuse the existing dimensions: images / audioSeconds / videoSeconds with
// perImage / perAudioSecond / perVideoSecond.
export const MEDIA_OPERATIONS = ['image', 'speech', 'transcription', 'video'] as const;
export type MediaOperation = (typeof MEDIA_OPERATIONS)[number];

export interface MediaFile {
  data: Uint8Array;
  mediaType: string;
}

export type CanonicalMediaRequest =
  /** `source` makes it an edit; `size` is 'WxH'. */
  | {
      type: 'image';
      model: string;
      prompt: string;
      count: number;
      size?: string;
      source?: MediaFile;
      mask?: MediaFile;
    }
  | { type: 'speech'; model: string; text: string; voice?: string }
  /** `durationSeconds` is measured on the server, never taken from the client. */
  | {
      type: 'transcription';
      model: string;
      audio: MediaFile;
      durationSeconds: number;
      language?: string;
    }
  | {
      type: 'video';
      model: string;
      prompt: string;
      durationSeconds: number;
      size?: string;
      source?: MediaFile;
    };

export interface CanonicalMediaResult {
  files: MediaFile[];
  /** Transcription text. */
  text?: string;
  usage: NormalizedUsage;
  /** Set by the orchestrator after settlement. */
  charged?: NanoUsd;
  /** Produced by the local demo provider: every consumer must label it as demo. */
  demo: boolean;
}

export interface MediaSupport {
  operations: MediaOperation[];
  imageEdit?: boolean;
  sizes?: string[];
  voices?: string[];
  maxCount?: number;
  maxDurationSeconds?: number;
}

export interface ProviderAdapter {
  readonly kind: ProviderKind;
  /** Adapters always stream internally; a non-streaming response is the collected stream. */
  chat(req: CanonicalChatRequest, ctx: UpstreamContext): AsyncIterable<CanonicalStreamEvent>;
  embed?(req: CanonicalEmbeddingRequest, ctx: UpstreamContext): Promise<CanonicalEmbeddingResult>;
  media?(
    req: CanonicalMediaRequest,
    ctx: UpstreamContext,
    onProgress?: (percent: number) => void,
  ): Promise<CanonicalMediaResult>;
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
  // ---- Supply (Phase 2). All optional: absent means a Phase 1 metered provider-level route. ----
  /** The supply account that served the attempt; absent or `null` for provider-level supply. */
  supplyAccountId?: string | null;
  /**
   * Absent = 'METERED': supplier cost is usage × `landedUnitCosts`, as in Phase 1.
   * 'FIXED_CAPACITY': the capacity was bought for a fixed price that is already recorded as an
   * expense. Then `landedUnitCosts` holds only the incremental per-usage fees (usually zero), and
   * billing stores usage × `planningUnitCosts` as the analytic `allocated_cost`, never as an expense.
   */
  costBasis?: CostBasis;
  /** Planning rate snapshot of a FIXED_CAPACITY attempt; `null` or absent otherwise. */
  planningUnitCosts?: UnitPrices | null;
  costRateId?: string | null;
  capacityReservationId?: string | null;
  failureClass?: SupplyFailureClass | null;
  /**
   * The part of the attempt beyond the prepaid amount, with the metered rate it is costed at
   * (0.3.1). Absent = all prepaid. Billing posts usage × unitCosts once; with split UNKNOWN or
   * unitCosts null nothing is posted and the usage goes to reconciliation.
   */
  overage?: (CapacityOverage & { unitCosts: UnitPrices | null }) | null;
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
  /** Media operations the model supports; `null` for chat and embedding models. */
  media: MediaSupport | null;
}

export interface GatewayCallOptions {
  funding: Funding;
  /** Unique per logical request; idempotency key for billing. */
  requestId: string;
  signal?: AbortSignal;
  surface?:
    'studio_chat' | 'studio_playground' | 'studio_compare' | 'studio_assistant' | 'studio_media';
}

export interface MediaCallOptions extends GatewayCallOptions {
  onProgress?: (percent: number) => void;
}

/** Used in-process by AI Studio. Runs the full authorize -> route -> settle sequence. */
/**
 * Why a listed model cannot be used on the asked surface. Coarse on purpose: a workspace learns
 * nothing about suppliers. NOT_PERMITTED_HERE = no source may serve this surface for this
 * workspace (agreement or policy); TEMPORARILY_UNAVAILABLE = sources exist but none can serve now.
 */
export type ListedModel = ModelDescriptor & {
  unavailable?: 'NOT_PERMITTED_HERE' | 'TEMPORARILY_UNAVAILABLE';
};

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
  /**
   * With `surface`, every listed model is checked the way a request of that surface would be
   * (same expansion and verdicts, nothing recorded, nothing held), and a model no route may serve
   * there carries `unavailable` (0.3.6). Without it the list is as before.
   */
  listModels(principal: Principal, options?: { surface?: SupplySurface }): Promise<ListedModel[]>;
  estimate(req: CanonicalChatRequest, principal: Principal, funding: Funding): Promise<NanoUsd>;
  /** One call for image, speech, transcription and video. Reserve -> execute -> settle like chat. */
  media(
    req: CanonicalMediaRequest,
    principal: Principal,
    opts: MediaCallOptions,
  ): Promise<CanonicalMediaResult>;
  estimateMedia(
    req: CanonicalMediaRequest,
    principal: Principal,
    funding: Funding,
  ): Promise<NanoUsd>;
}

/**
 * Lets billing ask the gateway about expired holds (token GATEWAY_DISPATCH).
 * Atomically gives up the requests that never reached a provider and returns their IDs: from
 * then on they never will, so their holds can be released. An ID missing from the result was
 * dispatched or is unknown: keep it for operator review. Repeatable.
 */
export interface GatewayDispatchPort {
  claimUndispatched(requestIds: string[]): Promise<Set<string>>;
}

/** One enabled route of an enabled provider, with what a request on it costs MuxAI now. */
export interface RouteCost {
  routeId: string;
  modelId: string;
  /** The provider connection of the route; lets supply economics name routes in margin breaches. */
  providerId?: string;
  /** Supplier cost plus procurement fees now in force; `null` = unknown. */
  landedUnitCosts: UnitPrices | null;
}

/**
 * Lets billing check a customer price against supplier cost at publication (token ROUTE_COST_PORT).
 * Returns the enabled routes of enabled providers for these models; a model without routes is absent.
 */
export interface RouteCostPort {
  activeRouteCosts(modelIds: string[]): Promise<RouteCost[]>;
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
