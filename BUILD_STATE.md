# BUILD_STATE

Concise and current. Update after every integration milestone and before context compaction.

## Clock

- Actual start: 2026-12-23 03:16 Asia/Tehran (+03:30) = 2026-12-22T23:46:28Z
- Hard deadline (start + 24h): 2026-12-24 03:16 Asia/Tehran = 2026-12-23T23:46Z
- Feature freeze (start + 20h): 2026-12-23 23:16 Asia/Tehran = 2026-12-23T19:46Z
- Elapsed at last update: H0:45 (ORION, TERRA, NOVA Wave 1 accepted and committed; all three on Wave 2; first migration requested from ORION)

## Runtime verification

- Main session model: Fable 5.2 (claude-fable-5-2), from the session runtime information
- Opus subagent probe: orion with model=opus reported "Opus 5.6, claude-opus-5-6"
- Sonnet subagent probe: luna with model=sonnet reported "Sonnet 5.6, claude-sonnet-5-6"
- `CLAUDE_CODE_SUBAGENT_MODEL` unset: yes; `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` unset: yes; spawn depth = 1
- Model fallbacks or substitutions observed: none recorded

## Environment (from preflight)

- OS / shell: Windows 11 Enterprise 10.0.26300; Git Bash for tooling, PowerShell 5 available (ExecutionPolicy RemoteSigned)
- Node / pnpm / git: Node 24.16.0, pnpm 12.25.1, npm 11.13.0, git 2.55.0; .NET runtimes 8.0 and 10.0 (no SDK); Python 3.14
- Docker: NOT installed. WSL not installed. No system PostgreSQL or Redis. Fallback in use: project-local PostgreSQL 18.7 (embedded-postgres npm binaries, 127.0.0.1:54320, .data/) and Microsoft Garnet 2.2.14 (NuGet package unpacked to .tools/garnet, MIT, SHA-512 b884cd56…dac24b2, run with .NET 10, 127.0.0.1:63790)
- CPU / RAM: i7-13620H 10 cores / 16 threads; 15.6 GB RAM with only ~2.5 GB free at start (memory pressure is the main capacity risk); D: 153 GB free
- Ports chosen: web 3000 / api 4000 (both free at preflight); PostgreSQL 54320; Redis-compatible 63790
- Network notes: npm registry reachable but slow (single requests up to 10–15 s); GitHub reachable; Playwright chromium-1255 already in the user cache; Chrome and Edge installed
- Pinned stack versions: TypeScript 6.0.3 (typescript-eslint supports <6.1; TS 7 not used), Next.js 16.5.3, React 19.3.1, Tailwind 4.3.5, NestJS 12.7.6 (ESM) on Fastify 5.12.10, Prisma 7.10.1 (multi-file schema verified, pg driver adapter), Zod 4.6.7, Vitest 5.1.2, SWC 1.16.32, ioredis 6.2.0, pg-boss 12.43.0, BullMQ 6.9.0 (unusable locally, see deviations), ESLint 10.17 + typescript-eslint 8.77

## Current phase

Wave 1 → 2 overlap. All six engineers running: ORION, TERRA, NOVA on Wave 2; LUNA and ATLAS finishing Wave 1; SOL on chat + playground. G2 (slice run by ASTRA) waits for ORION's first migration, ATLAS's seed and LUNA's screens.

## Gates

| Gate | Target | Status | Evidence |
|------|--------|--------|----------|
| G1 scaffold green | H1 | PASSED at H0:20 | typecheck 8/8 packages, lint clean, tests 9/9 (contracts 5, api 4 incl. real PostgreSQL + Redis), build api (SWC) + web (next build); API booted on :4000 and served /api/meta and /health/ready; worker entrypoint booted |
| G2 vertical slice + tests C D E J | H5 | pending | |
| G3 P0 complete + tests A B F G H I | H11 | pending | |
| G4 P1 features | H17 | pending | |
| G5 integrated, feature freeze | H20 | pending | |
| G6 final acceptance | H24 | pending | |

## Active agents

| Name | Agent ID | Current task | Started | Status |
|------|----------|--------------|---------|--------|
| ORION (opus) | acafe2ea1f59e82f5 | Wave 3: purge job, data deletion controls, download authorization helper, hardening pass; cuts migration 2 on ASTRA's message | H1:12 | running (Wave 2 accepted H1:10, commit fc4cbe9) |
| TERRA (opus) | a2f8fd7a51f0e5163 | Wave 2: subscriptions + EntitlementPort, budgets/caps, credit lots, reseller transfers, refunds/reversals, sweeper + reconciliation, operator pricing endpoints, Tests F G | H0:42 | running (Wave 1 accepted H0:41) |
| NOVA (opus) | a110756eda10c8b1a | Wave 2: routing engine, circuit breaker, health job, rate limits (Lua), tools/structured output, /v1/embeddings, /v1/messages, provider admin API with encrypted credentials, Tests H I | H0:45 | running (Wave 1 accepted H0:44) |
| ATLAS (sonnet) | aa9c39e6c26a4b5a6 | Phase 2 items 3–5: verify.ps1 real checks, Test A Playwright API spec, end-to-end start/verify/stop re-run, docs; seed backlog (plans, reseller transfer, payee details) waits for TERRA Wave 2 | H1:05 | running (seed accepted H1:04, commit e3eca53) |
| SOL (sonnet) | af0582638dc4316ae | studio.prisma, chat backend (SSE, temp chats, attachments), chat UI, playground | H0:46 | running |
| LUNA (sonnet) | a7d13c003291184d0 | Wave 2: wire remaining contracts (proof upload, invoice, key edit/rotate, password/sessions), People, budgets/subscriptions, admin screens, reseller area, landing + request access, mobile and a11y pass | H0:58 | running (Wave 1 accepted H0:57, commit dd00097) |

## Architecture decisions (deviations from docs/planning only)

- Data services are project-local (no Docker/WSL/PostgreSQL/Redis on the machine): embedded PostgreSQL 18 + Microsoft Garnet. `infra/local/services.mjs`. compose.yaml is kept but cannot be tested here.
- Garnet has no Redis streams → BullMQ cannot run locally (verified: `ERR unknown command XREAD`). Jobs go through a `JobRegistry` port; default driver pg-boss on PostgreSQL. A BullMQ driver is P1 and would be "Implemented but unverified". Lua rate-limit scripts verified on Garnet (5 of 20 allowed at limit 5).
- `apps/worker` folded into `apps/api` as a second entrypoint (`src/worker.ts`); job handlers live in `domains/<domain>/jobs/`. Reason: handlers need domain services; avoids cross-app imports and a second build.
- Internal packages export TypeScript source and run through Node 24 type stripping; API compiled by SWC (NestJS 12 is ESM-only; decorators need a transform). Relative imports carry `.ts`. Verified at runtime in api, worker and web.
- TypeScript 6.0.3 instead of 7.x: typescript-eslint peer range ends below 6.1.
- Contracts extended beyond 04-contracts.md (see changelog in `packages/contracts/src/index.ts`): RouteAttempt carries landed unit costs, PricingPort, DirectoryPort, AccessPort, AuditPort, NotificationPort, Clock, JobRegistry, AppError. Per-domain HTTP DTO files are owned by the backend domain owner.
- No pgvector available → plain array vectors scored in process (already allowed by 02-architecture).
- pnpm 12 auto-added six very recent releases to `minimumReleaseAgeExclude` (NestJS 12.7.6 ×4, lucide-react, @hookform/resolvers).

## Completed tasks

- Planning pack prepared before build start (docs/planning, .claude/agents).
- Wave 0: preflight, model probes, repository scaffold, contracts v0.1.0, data services, G1.
- TERRA Wave 1 (commit 57f6c50): packages/billing integer math, billing.prisma + append-only triggers, ledger posting under wallet row lock, BillingPort (authorize/settle/release/estimate), pricing v1, manual payments with idempotent approval. ASTRA re-ran 34/34 + 48/48 (Tests C, D, E ×100, J included) and read ledger, billing and payment approval code. Fixed a 3.5 h timestamp shift by pinning DB sessions to UTC.
- NOVA Wave 1 (commit 0f44380): packages/gateway (OpenAI chat dialect, demo adapter, OpenAI-compatible adapter, router v1 with margin guard), gateway.prisma, orchestrator (authorize → route → settle once), /v1/models, /v1/chat/completions, GatewayClient. ASTRA re-ran 92/92 + 33/33 and read orchestrator and router.
- ORION Wave 1 (commit f0e67ae): core.prisma, argon2id login with Lua attempt limiter, hashed sessions with idle/absolute expiry, CSRF + Origin check, API keys (HMAC verifier, show-once), Directory/Access/Audit/Notification ports, event bus, local storage, HTTP hardening. ASTRA re-ran 50/50 tests and read the critical code.

## Remaining tasks

- Everything in `docs/planning/03-agent-plan.md`, Wave 1 onward.

## Known issues

- No mail channel: invitation and reset links are returned to the inviter/operator (dev mailbox in demo mode); e-mail addresses are unverified. Accepted MVP limitation; must appear in the final report.
- AuditPort records outside the caller's transaction: domains record audit entries after commit (rule sent to TERRA, NOVA).
- Migration 2 status (H1:12): TERRA schema settled; waiting for NOVA and SOL to confirm, then ORION cuts.
- Leftover `.data/atlas space test/` (ATLAS clean-install copy; ignored by git). Not deleted: needs owner approval.
- `apps/api` typecheck currently has in-progress errors from Wave 2 work (ORION `rotatedAt`, TERRA `valueUsd`); must be zero before G2.
- BullMQ cannot be verified on this machine (no real Redis). Needs Docker Desktop or an owner-approved Redis for Windows.
- compose.yaml cannot be verified on this machine (no Docker).
- Low free RAM (~2.5–5 GB): watch memory with five engineers running.
- Login: 10 failed attempts lock an email for up to 15 minutes (anyone can trigger it) — accepted for the MVP, listed as a risk.
- Timeouts after dispatch park the customer's hold in RECONCILE until an operator or the sweeper resolves it (by design, 05 §4); operator resolution endpoints arrive in TERRA Wave 2.
- OpenAI-compatible adapter is implemented but unverified against any real provider (no credentials, no paid requests).
- API key spending limit is stored but not enforced until TERRA Wave 2 budgets land.
- Session CSRF secret is stored in clear in the sessions table (token itself is hashed) — acceptable for MVP; note in security review.

## Test results (latest run only; history lives in QA_REPORT.md)

- H0:45 by ASTRA on fresh `muxai_test_astra`: identity+isolation 50/50; packages/billing 34/34; api billing 48/48; packages/gateway 92/92; api gateway 33/33.
- H0:20 G1: `pnpm typecheck` 8/8 ok · `pnpm lint` clean · `pnpm test` 9 passed · `pnpm build` ok.

## Next executable actions

1. If engineers are not running (session resumed): `pnpm services:start`, then re-brief each engineer from `docs/agent-logs/<NAME>.md` and the Active agents table above.
2. `muxai_dev` has migration `20261223003106_init` applied (H0:50). A SECOND migration is required before G2: TERRA Wave 2 (budgets, plans, subscriptions, seats, allowance meters, new columns), SOL studio tables, NOVA `gateway/sql/02-administration.sql` are not in `init`. When TERRA, SOL and NOVA report their schemas settled, message ORION to cut it with `packages/database/scripts/cut-migration.mjs` (follow-up path unproven), then `pnpm db:migrate`.
3. Review each incoming report per 03-agent-plan §9 (read critical code, re-run tests on a fresh `muxai_test_astra`, check ownership, commit only that engineer's paths): LUNA Wave 1, ORION Wave 2, TERRA Wave 2, NOVA Wave 2, SOL chat, ATLAS phase 2 seed.
4. Seed is accepted (e3eca53) but NOT yet run on `muxai_dev` (blocked on the second migration). After that migration: run the seed on `muxai_dev`, start API :4000 and web :3000, run the slice script by hand; Tests C, D, E, J; gate G2. Tell ATLAS when TERRA Wave 2 is committed (seed step for plans/subscriptions/budgets).
5. LUNA Wave 2 is briefed (H0:58). When ATLAS's seed is accepted, tell LUNA to re-verify every screen against the real API (give it a port in 3100–3109 for web plus an API port and `muxai_test_luna`). TERRA was asked (H0:58) to add payee/seller details to the billing contract.
6. OWNER DECISION PENDING: `.data/atlas space test/` (ATLAS's clean-install copy, ~0.5 GB+, git-ignored) — deletion by ATLAS was blocked by the permission system; ASTRA must not delete it without the owner's explicit approval.
