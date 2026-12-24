# NOVA log

## NOVA report — Wave 1: gateway core for the vertical slice (2026-12-23 03:57)

Work completed:
- `packages/gateway`: OpenAI chat dialect (parse, completion, SSE, error envelope), collector, demo
  adapter, OpenAI-compatible adapter, destination policy, token estimator, priority router v1,
  `DEMO_MODELS` / `DEMO_PROVIDER` constants, mock upstream (`test/mock-upstream.ts`).
- `gateway.prisma` + `domains/gateway/sql/01-constraints.sql` (cost versions immutable, checks).
- Domain: orchestrator, `GET /v1/models`, `POST /v1/chat/completions`, `GET /api/models`,
  `GATEWAY_CLIENT`, `RATE_LIMIT_PORT` (no rules, always allows), demo catalog bootstrap.

Files modified: `packages/gateway/**`, `packages/database/prisma/schema/gateway.prisma`,
`apps/api/src/domains/gateway/**`, `apps/api/test/gateway/**`.

Dependencies added: none.

Tests executed:
- `pnpm --filter @muxai/gateway test` -> 6 files, 92 passed
- `node packages/database/scripts/test-db.mjs nova --push`, then in `apps/api`:
  `DATABASE_URL=<muxai_test_nova> REDIS_KEY_PREFIX=nova: pnpm exec vitest run test/gateway`
  -> 2 files, 33 passed (fakes for billing, pricing, access and the principal resolver)
- gateway typecheck clean; eslint on my paths clean; api typecheck: no error in my files, one in
  `identity/api-keys/api-key.service.ts` (ORION, in progress: `rotatedAt`).

Decisions:
- `cache_write_tokens` is a subset of the OpenAI prompt total, like `cached_tokens`.
- `finish` and `usage` are yielded only after settlement. Failures before content throw; later ones
  are `error` events. An aborted stream just ends.
- Output bound is always sent upstream (request value or the model maximum), so the reservation holds.
- Non-streaming answer that breaks half-way: customer gets 502 and `failed` with zero usage.
- Parameters without effect (seed, user, ...) are listed in `x-muxai-ignored-parameters`.
- `/v1/models` hides unpriced models; `/api/models` shows them with `prices: null`.
- Settlement that cannot be confirmed after 3 tries leaves `gateway_requests.settlement = HELD`
  with usage stored. No job repeats it yet (Wave 2).

Traps: zod `.partial()` on fields with `.default()` still fills defaults (it removed every route
capability once). `apps/api/test/gateway/harness.ts` truncates gateway tables and redirects to
`muxai_test_nova` unless DATABASE_URL is already a `muxai_test_*` database.

Next (Wave 2): Lua rate limits, weights, circuit breaker, health jobs, retries with backoff,
concurrency limits, credential encryption, provider admin API, embeddings, `/v1/messages`,
settlement repeat job.

## Wave 2 — routing, limits, dialects, provider administration (2026-12-23)

Work completed:
- `packages/gateway`: `route-state.ts` (breaker, leases, pauses; contract + memory store),
  `ranking.ts` (weighted score, tolerance groups, priority tie-break, shuffle), `router.ts` v2
  (context window, capacity, bounded retries, Retry-After, `executeEmbedding`),
  `dialects/openai-embeddings.ts`, `dialects/anthropic-messages.ts`, demo + HTTP `embed`, optional
  chat parameters forwarded.
- Domain: `state/` (Redis Lua route state, memory fallback), `limits/` (Lua sliding windows, rules,
  status), `credential-vault.ts`, `admin/` (providers, models, routes, costs, balance, health,
  monitoring), `jobs/` (provider health, settlement confirmation), `/v1/embeddings`, `/v1/messages`,
  `dialect-errors.ts` (filters + `registerErrorRenderer`).
- Endpoint list: header of `packages/contracts/src/http/gateway.ts`.

Tests: `pnpm --filter @muxai/gateway test` -> 130 passed. In `apps/api` with `REDIS_KEY_PREFIX=nova:`:
`pnpm exec vitest run test/gateway test/limits` -> 7 files, 86 passed (`real-modules.test.ts` runs the
whole AppModule with real billing and identity).

Decisions:
- A window bucket counts until all of it has left: a limit is never exceeded, release is up to one
  bucket late (5 s for 1m, 6 h for 7d).
- No retry on the same route after a timeout: the first request may still be running and billed.
- Failures scripted in a demo prompt do not touch the breaker; scripted by a route option they do.
- Changing the origin of a provider address deletes its credentials and disables it.
- Audit entries are written after commit (ASTRA's rule); a lost entry is logged, not returned as failure.
- Unconfigured provider is refused before credit is held.

Traps: Garnet/Lua numbers need `string.format('%.0f')`. Prisma rewrites the text of trigger errors on
model calls; use raw SQL when a test checks the message.

Next (Wave 3): vendor presets from verified documentation, native Anthropic/Gemini adapters, batch.

## Wave 3 — native adapters, new dialects, media, batches, operations data (2026-12-23)

Work completed:
- `packages/gateway`: adapters `anthropic.ts`, `gemini.ts`, `openai-media.ts`, `demo-media.ts`, `demo-video.ts`
  (shared `http.ts`), `provider-matrix.ts` (sources, notes, defaults), `media.ts`, dialects
  `openai-responses.ts` and `gemini-generate-content.ts`.
- Domain: `provider-kinds.ts` from the matrix (`verification: 'unverified'`), `/v1/responses`,
  `/v1/models/{id}`, `/v1beta/models[/{id}]`, `:generateContent`, `:streamGenerateContent`,
  `batch/` (`/v1/batches`), media client, transactional audit, key rotation, `claimUndispatched`,
  `ROUTE_COST_PORT` (`CatalogService.activeRouteCosts`), health history, `state/config-version.service.ts`.

Tests: gateway package 167 passed; `test/gateway` + `test/limits` 114 tests; whole API suite 498 passed,
1 failed (`test/isolation/route-authorization.test.ts`: 18 unreviewed `/api/studio/*` routes of SOL).
A built worker process ran a batch and recorded a health check through pg-boss.

Decisions:
- A batch item starts at most once; interrupted = failed, never repeated. Rate-limited items wait.
- Batches: 1,000 items, 24 h to start, results 72 h, content encrypted with the credential keys.
- Config edits set a random version in Redis, polled once a second; caches still expire after 5 s.
- Azure OpenAI, Bedrock, Vertex: planned, no adapter. No live speech or video provider.

Traps: inject a provider and add it to the module in one edit (shared tree). `[[demo:partial_error]]` is
the mid-stream failure. No fourth migration needed.
- Cancelled media call: the hold is released when the adapter knows what was billed
  (`UpstreamError.knownUsage`; today only the demo adapter), otherwise it stays in RECONCILE.

## Follow-up — dead keys, batch idempotency, presets, Azure/Bedrock/Vertex, speech (2026-12-23)

Work completed:
- Batches: `isApiKeyActive` before every item; an inactive key cancels its waiting batches without a charge.
  `Idempotency-Key` on `POST /v1/batches`: the batch ID is derived from API key + header (no column).
- Adapters: Azure OpenAI (v1 API, `openai-compatible.ts`), `bedrock.ts` (`aws-sigv4.ts`,
  `aws-event-stream.ts`), `vertex.ts` (service account, shares `gemini.ts`), `gemini-speech.ts`.
- Options `jsonSchema`, `region`, `project`, `location`; `omitParameters` takes `temperature`, `top_p`.
- `GatewayClient.embed` returns `charged`; typed money uses `usdAmountInputSchema`.

Tests: gateway package 211 passed; `test/gateway` + `test/limits` 120 passed; API build ok (198 files).

Decisions:
- A schema request on a route with `jsonSchema: false` is refused (another route may serve it), never stripped.
- Same Idempotency-Key with another endpoint or other custom_ids = 400. Changed bodies under the same
  custom_ids are not noticed: the first batch is returned.
- Azure: v1 API, so no `api-version`; the deployment name is the upstream model.
- Vertex: `token_uri` of the key file is ignored; a failed token request is never the customer's error.

Not verified against any real provider. Live video: no provider, demo only.

## NOVA report — Customer API reference (docs/api-reference.md)

Work completed:
- `docs/api-reference.md`: authentication, every `/v1` and `/v1beta` endpoint, batches, charging and streaming,
  tools, structured output, images, errors, limits, timeouts, compatibility gaps, SDK settings, what is hidden.
  Examples were run on an own demo stack (port 4110, worker, `muxai_test_nova`, prefix `nova:`), all stopped.
- Fixed while writing: `/v1/responses` named Chat Completions fields for output-limit and context errors (now
  `max_output_tokens`, `input`); `text.*`, `reasoning.*`, `output_config.*` and `thinkingConfig.*` settings
  without effect are now named in `x-muxai-ignored-parameters`; misleading refusal text for `max_tool_calls`
  and `top_logprobs`.

Tests: gateway 213 passed; API `test/gateway test/limits` 121 passed; typecheck gateway and api, ESLint clean.

Known limitations (documented, not changed):
- No capability or price information for API keys; no `x-ratelimit-*` headers; ignored parameters inside message
  parts and in batch items are not reported.
- A single request larger than a token limit still gets `retry-after`, so SDKs retry it for nothing.
- Vision forms were run with the capability switched on for a demo model in the private database only.
- Anthropic SDKs, Google SDKs, the OpenAI Python SDK and AI coding tools were not run.

## NOVA report — Limits that can never fit, model discovery, holds in the API reference

Work completed:
- A single request above a whole token limit: 429, `x-should-retry: false`, no `retry-after`, clear message, in all
  dialects; found also when another limit is full for longer. Batch items like that now fail at once even while
  other tokens are in use (they waited before).
- `muxai` object on `/v1/models` (kind, capabilities, limits, the workspace's prices); capabilities in
  `description` and a truthful `supportedGenerationMethods` on `/v1beta/models`.
- API reference: §3.1 rewritten after `assessment.ts` (a timeout or an early disconnect keeps the credit held),
  §2.1, §2.6, §2.7, §3.5-3.7 and the gaps tables updated with real output.
- Router: a caller who leaves before anything was sent no longer leaves an attempt that says "may have reached the
  provider", which would have kept the hold.

Tests: gateway 214 passed; API `test/gateway test/limits` 131 passed; typecheck, ESLint, Prettier clean.

Known limitations: no reasoning capability in the model record; the usage list does not show that a hold is open.

## NOVA report — SDK results in the API reference

- `docs/api-reference.md` §5: results of the Anthropic and Google JavaScript SDKs (run by ASTRA, not by NOVA) and
  the required `v1beta` pin for Gemini clients.
- Gemini generation under `/v1` was considered and not added: model listing through that SDK would still be
  silently empty, so its users need the `v1beta` pin anyway, and `?key=` on `/v1` would need a change in the
  identity domain. No code changed, no tests run.
- Follow-up: added the OpenAI and Anthropic Python SDK results to §5 (run by ASTRA). Documentation only.

## NOVA report — feature inventory and gateway library evaluation

- Read-only inventory of SPEC §8, §9, §10, §15 (rate limits) and §20 (demo provider), delivered in the report.
- Found gaps: `provider.low_balance` and `provider.health_changed` have no subscriber, so nobody is notified;
  `renewalDate` is stored without a reminder or a test; the 30-day window has no test; synchronous endpoints do not
  read `Idempotency-Key`; routes have no policy field; capacity means concurrency only.
- New `docs/gateway-library-evaluation.md` (desk evaluation, no trial).
- Tests: gateway 214 passed; API `test/gateway test/limits` 131 passed.

## NOVA report — hardening round

- Demo vision: `muxai-demo-large` has the vision capability (`packages/gateway/src/demo-catalog.ts`); the demo answer states
  the number, type and size of images and that they are not looked at; 800 input tokens per image. Demo model
  capabilities in an existing database follow the build at start; other operator edits are kept.
- 429 of a request or token limit: `x-ratelimit-{limit,remaining,reset}-{requests,tokens}` and `x-muxai-limit-*`.
- New tests: image input over HTTP in four shapes, 1h/1d/30d windows, renewal date, switching a route off, model
  mapping and reported model after failover.
- Tests: gateway 216 passed; API `test/gateway test/limits` 149 passed; `test/studio/chat.test.ts` 25 passed.

## NOVA report — provider events for notifications

- `provider.low_balance` and `provider.health_changed` carry `providerName` and `occurredAt`. The low-balance event is
  repeated on every run (once a minute) while the balance is low, with the unchanged start time of the episode, so a
  lost one is made up for; subscribers must be idempotent on `(providerId, occurredAt)`.
- `provider.health_changed` is still published once, after the status is stored: a crash in between loses it.

## NOVA report — Persian demo image line

- Type and size are worded in Persian with the Latin type and the number in directional isolates; checked by eye in an RTL page. Gateway tests: 216 passed.

## NOVA report — Phase 2 Wave 1: supply sources in the router

- `packages/gateway/src/supply/`: agreement gate, eligibility, RR/WRR/priority, pool ordering, admission and settlement
  per attempt, synthetic adapter (demo only), adapter template, synthetic catalog. One router: candidates have a `source`.
- API: `domains/gateway/supply/` (ports looked up lazily, source expansion, order, enforcement),
  `SyntheticCatalogService.ensure()` (nothing calls it yet: seed), `domains/supply/routing/` (health, connection,
  pool policies), `sql/30-routing.sql`, new columns in `gateway.prisma`, two tables in `supply-routing.prisma`.
- Provider origin change refused while supply credentials exist or that cannot be checked.
- Decisions: port missing or failing = capacity ineligible, metered untouched; attempt numbers whose reservation was
  made but not dispatched are used up; capacity is ordered before metered; default strategy round robin; the router
  feeds route state itself, `SupplyHealthPort.report` is only for outcomes seen elsewhere (else counted twice).
- Slice proven with all real ports in process (`test/supply/routing/slice.test.ts`), not yet over ports 4000/4500.
- Traps: new accounts have routing off; a uniform token rate must stay below the cached-input price or the margin guard
  refuses; suites with a fake engine must delete their attempts (capacity invariant 4 reports them).
- Tests: gateway 313 passed; API `test/supply/routing` 42, `test/gateway` 127, `test/limits` 22 passed.
- Not done (Wave 2): incident screens, decision storage, simulator, nine more strategies, hybrid policies, policy API,
  `permittedRoutingStrategies`.

## NOVA report — Phase 2 Wave 2: strategies, policies, decisions, simulator, incidents, health

- One planner (`domains/gateway/supply/supply-planner.service.ts`) serves requests, simulator and preview (`dry`: cursors
  only read, capacity asked with `dryRun`). Twelve strategies, six hybrid policies, constraints, all pure in the package.
- `supply_routing_policies` is generic: scope POOL (strategy) or MODEL (hybrid policy); immutable after activation, also
  by trigger. API in `domains/supply/routing/`, paths in `packages/contracts/src/http/supply.ts` (NOVA section).
- Rules: unreadable policies fail the request; a workspace in DEDICATED_ONLY mode gets no metered supply for any model;
  a strategy the agreement does not permit excludes its sources, the default round robin included.
- UNSUPPORTED_MODEL and INVALID_CONFIGURATION block account × model until the incident is resolved.
- Free check `supply.health-probe`: 3 passing failures -> DEGRADED, a good check undoes only its own DEGRADED.
- `gateway.close-interrupted`: FAILED/abandoned if never dispatched, else INTERRUPTED/UNKNOWN with `completed_at` null
  (capacity invariant 4 looks at finished requests only). A class of its own: a Phase 1 test pins GatewayJobsService.
- Repeated settlement of a capacity attempt now carries its costs (stored on `gateway_attempts`).
- Traps: policies are cached 5 s, call `RoutingPoliciesService.changed()` after a direct insert; push the test database
  again when another area changes its schema (P2022 = column missing).
- Tests: gateway 367; API `test/supply/routing` 115, `test/gateway` 127, `test/limits` 22 passed.
- Tests 2 and 3: exact sequentially; 20 parallel clients in one process: 100-100, and 500/300/200.
- Open: H1, H2 (Wave 3); pools without accounts cannot get a policy (the inventory port does not name them).

## NOVA report — Phase 2 Wave 3: H1 idempotency, H2 pinned connections, contract follow-ups

- H1: `domains/gateway/idempotency.service.ts`, table `gateway_idempotency_keys`, column `gateway_requests.charged`. The key is
  taken in the transaction that opens the request record, so there is never a key without a record. 409 in progress, 409
  completed (original ID, status, charge in headers), 422 other request. A key is free again after 24 h, or when the first
  request ended refused or failed with nothing charged and no hold left; never after INTERRUPTED or a parked hold.
- H2: `packages/gateway/src/adapters/connection.ts`: the address check runs in the socket's own lookup. New dependency undici.
  Importing undici also replaces the dispatcher behind the global `fetch` of the process.
- Job `gateway.retention` (hourly): expired keys; decisions older than 90 days unless an unresolved incident names the request.
- An unreadable workspace profile now refuses metered supply too. `recheck` reads one account. Empty pools can get a policy
  (`POOL_NOT_AVAILABLE` when gone). `RouteCost.providerId` is filled.
- Tests: gateway 376; API `test/gateway` 150, `test/supply/routing` 121, `test/limits` 22 passed.
- Open: retention age needs an environment variable; health port for TERRA is proposed, not built.

## NOVA report — P2-3 credential echo, H9 log fields, reliability port, final charge of duplicates

- P2-3: `packages/gateway/src/secrets.ts`. Every adapter failure leaves through `classify(error, call)`, which masks each word
  of `detail`, and drops a quota signal's key, that shares a run of 8 characters (any case, also Base64) with the call's
  credentials, the token fetched for it or the signed assertion. The router repeats it with the attempt's credentials. A usage
  report whose window or model is named like the credential is refused.
- H9: attempt, skip and bookkeeping lines carry `route= account= pool= capacityReservation=`.
- `SUPPLY_RELIABILITY_PORT`: `domains/supply/routing/reliability.service.ts`. Aborted attempts are not counted.
- `ROUTING_DECISION_RETENTION_DAYS` replaces the constant. `IDEMPOTENCY_REFUSALS`, `IDEMPOTENCY_HEADERS` (http/gateway.ts) and
  `ROUTING_REFUSAL_CODES` (http/supply.ts) are the published vocabulary.
- Duplicates read the charge through billing's `REQUEST_CHARGE_PORT`: OPEN -> in progress, UNDER_RECONCILIATION -> no charge
  header, port absent or request unknown -> `gateway_requests.charged`. It is read after the claim's transaction has ended.
- A key stays blocked after an operator released a parked hold (the header then says 0).
- Two API processes, one database, one key: `test/gateway/two-processes.test.ts` (ports 4116, 4118, 4119; builds into
  `dist-nova-processes` and removes it).
- Capacity reads are not batched: about 9 queries per account per request, only for strategies that compare capacity. 20
  parallel clients, p50 of the read: 20 / 43 / 79 / 321 ms with 1 / 5 / 10 / 20 accounts. Cost rates add 2 queries per account
  for every strategy.
- Tests: gateway 405; API `test/gateway` 153, `test/supply/routing` 123, `test/limits` 22, supply-log-redaction 7 passed.

## NOVA report — Query cost of one request, one usage figure, dispatch mark per attempt, D1, D3, D4, preview default

- Dispatch mark: `RequestLogService.dispatching` runs before EVERY adapter call (router option `beforeDispatch`), after the
  capacity mark, only while the request is PENDING. `gateway_requests.dispatched_at` NULL proves "nothing sent" on capacity,
  metered and mixed plans. A suspended process that wakes up after its request was given up sends nothing. Billing's sweep
  (`claimUndispatched`, reason UNDISPATCHED) is the only automatic release path.
- Cached across requests: catalog rows only, checked by one `xmin`/`ctid` stamp query per request, no TTL. TTL caches broke
  Test 11 and the Phase 1 media test: do not bring them back. Costs, status, holds, quota and capacity are read fresh.
- Queries per served capacity request: 126 -> 122 (1 account), 144.4 -> 122.3 (10 accounts). Bound of 122 in `slice.test.ts`.
- P2-5: capacity, billing and the stored attempt take one figure. Open: a stream cut by the supplier after content (capacity
  books the whole hold, the customer the delivered count).
- D1: a throwing `reserve` skips the source. D3: `OperatorTextPipe` on gateway and routing bodies. D4: second factor on provider
  keys, purchases, balances, route costs and a provider's address.
- Preview of a pool draft without a model takes the first model the pool serves, else 409 `POOL_SERVES_NO_MODEL`.
- Tests: gateway 409; API `test/gateway` 159, `test/supply/routing` 138, `test/limits` 22 passed. The whole api suite has not been
  run by NOVA: the slot was requested, not yet given.

## NOVA report — D11: broken-off streams at the capacity engine (contract 0.2.7)

- `router.ts`: an answer the supplier ended after content is settled with the counted estimate. When the customer left or our
  timeout ended it, `usage: null` goes to `settle` and the engine books the whole hold. The charge is unchanged.
  The stored attempt now also has the count when a non-streaming answer broke off (was null; the customer still pays nothing). Usage reported by the supplier wins. An answer we stop reading
  because it is malformed is settled with `null` too (`UpstreamError.stoppedByUs`, set by `malformed()`).
- Health probe: the next failing check undoes an operator's ACTIVE during an outage.
- Tests: gateway 412; API `test/gateway` 159, `test/supply/routing` 139, `test/limits` 22, defects 2, one-figure 2, settlement 32 passed.
- Phase 1 test "knows when nothing was sent" no longer depends on a freed port: it calls 127.0.0.2 on a port the test itself holds on
  127.0.0.1. The body-timeout line of `classify` has a test (`connection.test.ts`). Gateway unit tests: 413, five runs in a row.

## NOVA report — Inside a transaction only its handle may query (contract 0.2.8)

- `policies.service.ts`: `activationProblem` runs before the transaction; under the lock the strategy is compared and the
  activation starts again when the draft was edited (`DraftEditedError`). `providers.service.ts`: `providerUsage` gets the
  transaction and stays inside it, because the inventory locks the same provider row.
- Checked: `orchestrator.service.ts` opens no transaction and takes no lock. `authorize` (326) runs after `requests.open` has
  returned; `settle` / `release` (686/687) after `requests.finished`. The capacity port is called by the router only, outside any.
- Tests: `test/gateway/single-connection.test.ts` (every write of the gateway and routing controllers, customer requests with
  repeated keys, batches, jobs, on a pool of one connection; a new write route without a call there fails the last test);
  in `slice.test.ts` two crowds of 30, an edit during activation, and the supply path on one connection.
  With the old services the activation and the move fail, everything else passes: these were the only two.
- API `test/gateway` 169, `test/supply/routing` 143, `test/limits` 22 passed.

## NOVA report — D36: starting something again asks for the second factor

- `admin.controller.ts`: PATCH models and routes ask when `enabled` is present and not exactly `false`; PATCH providers also when
  `baseUrl`, `supplyType` or `supplyAgreementId` is present. `routing.controller.ts`: activating a policy always asks; drafts,
  preview and discard do not. Switching off alone never asks.
- New test file `test/gateway/restart-second-factor.test.ts` (2 tests). NOT RUN by NOVA (ASTRA's instruction: typecheck and
  eslint only); both are clean. No existing test needed a change.
- Reported, not changed: resolving an incident with a model puts the account back into use for that model; provider and route
  `options.project` (Vertex) decides which Google Cloud project is billed; loosening a rate limit; model limits and
  `maxConcurrency` reach the size of a hold and the load on a supplier.
- Added by ASTRA's decision: `options` on PATCH providers and routes (any value) and `incidents/:id/resolve` (always) ask too;
  acknowledging stays open. Left open: model limits, `maxConcurrency`, `supplierId`, rate-limit rules. Providers, models and
  routes are always created switched off.
- `createRoute` and `createModel` set `enabled: false` last, so no field of the body can win.

## NOVA report — Phase 3 Wave 1: profile registry, contracted-supplier adapter, GLM slice (claude-opus-5-6)

- New: `packages/gateway/src/supply/{profiles,parsers,contracted}/**`, `supply/metered.ts`; kinds `zai`, `moonshot`,
  `contracted_supplier`. Rows of the last one are changed under Supply only (409 `MANAGED_UNDER_SUPPLY`).
- Address rule: `contracted/connection.ts` `connectionRefused`, asked by `supplyRejection` and before a credential is opened.
- Demo mode calls loopback only: `staysUncalled`, asked by `supplyRejection` and by the adapter before `chat` and `get`. It was
  missing until this report. Ordinary metered providers keep the Phase 1 destination policy.
- `RouteAttempt.overage` is UNKNOWN from the start of an attempt that may overflow until the engine answers; stored with the
  attempt and repeated by `confirmSettlements`. `marginUnitCosts` = per unit the dearer of planning rate + fees and metered rate.
- Tests: gateway 540 passed; `test/supply/routing` 152 passed, 1 failed (query budget 126 > 122: `overageFacts` and
  `supply_overflow_usages`, ORION and VEGA); `test/gateway/operations.test.ts` 7 passed, 1 failed (Phase 1 assertion that every
  kind is offered, conflicts with D-P3-1; for ASTRA).
- Not done: hybrid overflow against the real capacity engine from the gateway (fake engine only). No live call was made.
- Next (Wave 2): distribution preview, zero weight, per-account caps, pause with draining, balance read on Providers.

## NOVA report — Phase 3 Wave 2: request distribution (claude-opus-5-6)

- New reads: `POST routing/preview-distribution`, `GET routing/pools/:poolId/shares`, `GET routing/drain`, `POST providers/:id/supplier-balance`.
  The preview uses the router's own `measure` / `arrange` on a copy of the figures; a test compares every table and Redis key.
- Weight 0 = standby in every strategy (serves only what all others refused). Not the same as the member switch.
- `constraints.accountReserves` of a pool policy keeps units or a share of one account back; its dedicated workspace is exempt.
- Margin refusals carry the planning rate, the metered rate and the limit (candidates, simulator, preview).
- `listModels(principal, { surface })`: `OrchestratorService.unavailableModels`. Quota is not asked.
- Beyond a used-up bundle an account ranks after prepaid capacity (CAPACITY_AWARE, LEAST_UTILIZATION) and at its metered rate
  (cost strategies). Turn-based strategies keep their turns.
- T-G2: `contracted.test.ts` runs on ORION's connection routes and VEGA's engine, with a non-renewing bundle, the overage gate and
  a hybrid overflow. The definition, the stop confirmation and the operating limit are still written as rows (no routes yet).
- The failure ORION saw at line 549 was the first draft of that test: it expected KNOWN for the request on the bundle's boundary,
  which the engine always settles as UNKNOWN. Draft: 5 of 5 failed; current file: 8 of 8 passed on new databases.
- Tests: gateway 562, `test/supply/routing` 175, `test/gateway` 171, adversarial second factor 15, all passed. No live call was made.

## NOVA report — Phase 3 Wave 2, follow-up and VEGA's findings on Providers (claude-opus-5-6)

- `PROVIDER_CREDENTIAL_PORT` is provided and exported by the gateway module (`CatalogService.credentialInProviders`): every stored
  field, trimmed, a service account by its private key; through the given handle; no row lock. An unreadable stored key answers 503
  `PROVIDER_CREDENTIALS_UNREADABLE`, never "no". The stand-in in `test/identity/helpers.ts` can go.
- `isInteractivePlanAddress` (`profiles/index.ts`): refused under Providers for every kind on create, edit, credentials and enabling
  (400 `INTERACTIVE_PLAN_ADDRESS`); old rows are not eligible; `adapters/http.ts` refuses the final address before the name is looked
  up. A host that only plans name is refused as a whole. `allowsBaseUrl` / `resolveBaseUrl` refuse it for contracted connections too
  (`token-plan` passed as a WorkspaceId before).
- `isInteractivePlanKey({ kind, baseUrl }, key)`: by kind, or by any host of the profile's seller.
- An account query with `free: false` is never sent. The preview uses `overflowMetered`. T-G2 is set up over HTTP only.
- `leftovers.ts`: `slice.test.ts` and `contracted.test.ts` no longer need an empty database.
- Tests on new databases: gateway 594, `test/gateway` 185, `test/supply/routing` 177, `contracted.test.ts` 5 x 11, `supply-keys.test.ts`
  11, `test/supply/inventory` 137, all passed. No live call was made.
- Next: `keepBack` on every reserve (contracts 0.3.10), `account_reserve`, a refused `markDispatched`, the drain page.

## NOVA report — Phase 3: account reserve kept by the engine, late stops, drain view (claude-opus-5-6)

- `RouteCandidate.keepBack` is set in `SupplySourcesService.expand` from the pool policy's `accountReserves`, unless the account or its
  pool is dedicated to the workspace; `admitSource` and the simulator's dry run pass it to `reserve`. The planner still checks first.
  Only a pool policy can name an account reserve (`routingPolicyProblem`), so there is never a second one to compare with.
- `account_reserve` from the engine is a capacity refusal: next candidate, or 503 `no_eligible_route`.
- A false from `markDispatched`: hold released, next candidate or 503, no charge. The decision names what was stopped (the eligibility
  check is repeated once), `reservation_expired` only when nothing was.
- Drain view: unchanged code. The figures count holds from `reserve` on and are read after the switches; tested before the hold and
  between hold and mark on the real engine.
- Known limits: the China platforms `open.bigmodel.cn` and `api.moonshot.cn` are not in the profile registry, so neither a plan's
  address nor a plan's key is recognised there for a generic provider. `capacityReserveBps` (whole pool) is still checked by the
  planner only. The drain view does not list a connection or a mapped model that is switched off as a reason.
- Follow-up (contracts 0.3.11): `keepBack` carries the pool's `capacityReserveBps` for every request through the pool, the dedicated
  workspace included, beside the account's own reserve (its dedicated workspace exempt); of two shares the larger. The planner calls
  both `account_reserve` as the engine does (`capacity` before). The drain view has `CONNECTION_DISABLED` and `NO_ACTIVE_MODEL`.

## NOVA report — Phase 3: no open overflow left on the shared database (claude-opus-5-6)

- `contracted.test.ts` calls TERRA's `closeOpenOverflows` in `afterAll`, before its application closes. After the file on a new
  database: 2 attempts with an unknown split, 0 of them open. 13 passed.
- My other gateway and routing files were checked by reading only: those with an overflow have fake billing and write no usage
  record; those with real billing have no hybrid account.
