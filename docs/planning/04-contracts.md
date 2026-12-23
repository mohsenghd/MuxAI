# 04 — Shared Contracts

ASTRA turns this document into `packages/contracts` in Wave 0. It is the only place where
cross-domain types live. Shapes are normative; names may be adjusted for consistency, with the
change logged at the top of the package.

## Conventions

- Money: `NanoUsd = bigint`. 1 USD = 1,000,000,000. In JSON, money is a decimal string of USD
  with exactly nine fraction digits (`"10.000000000"`); the UI formats it. Never a JSON number.
- IDs: opaque strings. Timestamps: ISO 8601 UTC.
- Every boundary type has a Zod schema; TypeScript types are inferred from the schema.

## Principal

```ts
type Principal =
  | { kind: 'session'; userId: string; sessionId: string; workspaceId: string;
      role: 'ADMIN' | 'MEMBER'; isPlatformOperator: boolean; workspaceIsReseller: boolean }
  | { kind: 'api_key'; apiKeyId: string; workspaceId: string; ownerUserId: string | null };
```

Resolved once per request by ORION's global guard and attached to the request. Handlers and
services receive it as an argument. It is the only trusted source of `workspaceId`.

## Usage

```ts
interface NormalizedUsage {
  inputTokens: number;        // uncached prompt tokens only
  cachedInputTokens: number;  // cache reads
  cacheWriteTokens: number;   // cache writes, where the provider bills them
  outputTokens: number;       // all generated tokens, including reasoning
  reasoningTokens: number;    // informational subset of outputTokens; never billed again
  images: number;
  audioSeconds: number;
  videoSeconds: number;
  requests: number;
  source: 'provider' | 'estimated' | 'unknown';
}
```

Categories do not overlap. Adapters convert provider-specific totals into this shape.

## Billing ports (implemented by TERRA)

```ts
type Funding = 'wallet' | 'subscription';

interface UnitPrices {                 // nUSD per 1,000,000 tokens unless stated
  input: NanoUsd; cachedInput: NanoUsd; cacheWrite: NanoUsd; output: NanoUsd;
  perImage?: NanoUsd; perAudioSecond?: NanoUsd; perVideoSecond?: NanoUsd; perRequest?: NanoUsd;
}

interface AuthorizeInput {
  principal: Principal;
  funding: Funding;
  modelId: string;
  requestId: string;          // unique per logical request; idempotency key
  estimate: { inputTokens: number; maxOutputTokens: number; images?: number;
              audioSeconds?: number; videoSeconds?: number };
}
interface Authorization {
  reservationId: string;
  reserved: NanoUsd;
  priceVersionId: string;
  maxLandedUnitCosts: UnitPrices;      // margin guard: a route whose landed unit cost
                                       // exceeds any of these is ineligible
}

interface SettleInput {
  reservationId: string;
  usage: NormalizedUsage;
  attempts: RouteAttempt[];            // every upstream attempt, including failed ones
  outcome: 'completed' | 'partial' | 'failed';
}
interface Settlement {
  charged: NanoUsd;
  released: NanoUsd;
  usageRecordId: string;
  reconciliation: 'none' | 'pending';
}

interface BillingPort {
  authorize(input: AuthorizeInput): Promise<Authorization>;   // throws BillingError
  settle(input: SettleInput): Promise<Settlement>;            // idempotent per reservation
  release(reservationId: string, reason: string): Promise<void>;        // idempotent
  estimateCost(input: Omit<AuthorizeInput, 'requestId'>): Promise<NanoUsd>;  // no side effects
}
```

- `authorize` validates budgets, spending caps and balance, then reserves atomically.
- `settle` computes the customer charge from the recorded price version and the supplier cost
  from the route cost version. The gateway never computes money.
- `outcome: 'failed'` with zero usage and no attempt that reached a provider releases in full.
  Anything uncertain is settled with what is known and flagged `reconciliation: 'pending'`.

`EntitlementPort` exposes the same `authorize / settle / release` shape for subscription
allowance and additionally `getAllowance(principal)` returning limit, consumed, remaining and
reset date. `BillingPort.authorize` with `funding: 'subscription'` delegates to it; it never
falls back to the wallet.

`BillingError` codes: `INSUFFICIENT_CREDIT`, `BUDGET_EXCEEDED` (with scope and reset time),
`SPENDING_CAP_REACHED`, `ALLOWANCE_EXHAUSTED` (with reset date), `NO_ACTIVE_SUBSCRIPTION`,
`MODEL_NOT_PRICED`, `WORKSPACE_SUSPENDED`.

## Gateway

```ts
interface CanonicalChatRequest {
  model: string;                       // MuxAI model ID as requested by the customer
  messages: CanonicalMessage[];        // roles: system | user | assistant | tool
  tools?: CanonicalTool[];
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  responseFormat?: { type: 'text' } | { type: 'json_object' } | { type: 'json_schema'; schema: unknown };
  temperature?: number; topP?: number; maxOutputTokens?: number; stop?: string[];
  stream: boolean;
}
// Content parts: text | image (url or base64) | file reference | tool_call | tool_result

type CanonicalStreamEvent =
  | { type: 'start'; routeId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; usage: NormalizedUsage }
  | { type: 'finish'; reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error' }
  | { type: 'error'; error: GatewayError };

interface ProviderAdapter {
  readonly kind: ProviderKind;
  chat(req: CanonicalChatRequest, ctx: UpstreamContext): AsyncIterable<CanonicalStreamEvent>;
  embed?(req: CanonicalEmbeddingRequest, ctx: UpstreamContext): Promise<CanonicalEmbeddingResult>;
  image?(...): ...; speech?(...): ...; transcribe?(...): ...; video?(...): ...;
  healthCheck(ctx: UpstreamContext): Promise<{ ok: boolean; latencyMs: number; detail?: string }>;
}

interface RouteAttempt {
  routeId: string; providerId: string; upstreamModel: string;
  startedAt: string; firstByteMs: number | null; totalMs: number;
  result: 'success' | 'error' | 'timeout' | 'rate_limited' | 'aborted';
  reachedProvider: boolean;            // false when the request never left the gateway
  usage: NormalizedUsage | null;       // what the provider reported, if anything
}

interface GatewayClient {              // used in-process by AI Studio
  chat(req: CanonicalChatRequest, principal: Principal, opts: { funding: Funding; requestId: string;
       signal?: AbortSignal }): AsyncIterable<CanonicalStreamEvent>;
  listModels(principal: Principal): Promise<ModelDescriptor[]>;
  estimate(req: CanonicalChatRequest, principal: Principal, funding: Funding): Promise<NanoUsd>;
}
```

Adapters always stream internally; a non-streaming response is the collected stream.
`ModelDescriptor` carries ID, display name, capabilities (streaming, tools, structured output,
vision, embeddings, image, audio, video), context window and the customer's unit prices. It
never carries supplier, route, cost or margin.

`RateLimitPort.check(principal, modelId, cost)` returns allow, or deny with the limiting
scope, window, current consumption, limit and reset time. Implemented by NOVA.

## Error model

Canonical `GatewayError` codes, mapped to each dialect's envelope by the inbound layer:

| Code | HTTP | Notes |
|---|---|---|
| `invalid_api_key` | 401 | also revoked or expired |
| `permission_denied` | 403 | model restricted for this key, member or plan |
| `model_not_found` | 404 | |
| `capability_unsupported` | 400 | model lacks a requested capability |
| `invalid_request` | 400 | validation |
| `insufficient_credit` | 402 | wallet |
| `allowance_exhausted` | 402 | subscription; includes reset date |
| `limit_exceeded` | 429 | includes scope, window, reset time, `Retry-After` |
| `no_eligible_route` | 503 | no route satisfies capability, health, capacity or margin |
| `upstream_error` | 502 | provider detail sanitized |
| `upstream_timeout` | 504 | |
| `provider_not_configured` | 503 | live mode without credentials |

`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/models` use the OpenAI error
envelope; `/v1/messages` the Anthropic envelope; Gemini-compatible routes the Google envelope.
Take each envelope's exact shape from the provider's official documentation.

## HTTP surface

| Prefix | Auth | Audience |
|---|---|---|
| `/v1/models`, `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/batches` | `Authorization: Bearer mux_…` | customers |
| `/v1/messages` | `x-api-key` or bearer | customers |
| `/v1beta/models/{model}:generateContent`, `:streamGenerateContent` | `x-goog-api-key` (preferred) or `?key=` | customers |
| `/api/auth/*`, `/api/me`, `/api/workspaces/*` | session cookie | web app |
| `/api/billing/*`, `/api/subscriptions/*`, `/api/reseller/*` | session cookie | web app |
| `/api/studio/*` | session cookie | web app |
| `/api/admin/*` | session cookie + platform operator | web app |
| `/health/live`, `/health/ready` | none | local tooling |

`/api` responses: `{ data }` on success, `{ error: { code, message, details? } }` on failure,
cursor pagination for lists. Messages are English keys; the web app localizes them.

## Storage

```ts
interface StoragePort {
  put(key: { workspaceId: string; area: 'documents' | 'media' | 'payments' | 'exports'; name: string },
      body: Uint8Array | NodeJS.ReadableStream, meta: { contentType: string }): Promise<StoredObject>;
  get(ref: StoredObjectRef, principal: Principal): Promise<NodeJS.ReadableStream>;  // checks workspace
  delete(ref: StoredObjectRef, principal: Principal): Promise<void>;
}
```

## Domain events (in-process, after commit)

`payment.approved`, `wallet.low_balance` (70 / 90 / 100), `subscription.activated`,
`subscription.expired`, `apikey.revoked`, `member.suspended`, `provider.health_changed`,
`provider.low_balance`. Consumers must be idempotent. Events are notifications only; no
financial state depends on an event being delivered.
