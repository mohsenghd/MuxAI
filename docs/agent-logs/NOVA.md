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
