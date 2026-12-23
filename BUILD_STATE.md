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

Wave 3 (P1 breadth) for ORION, TERRA, NOVA, SOL; LUNA on Wave 2 items 4–6; ATLAS on docs, e2e and perf. G2 PASSED. Next gate G3: Tests A, B, F, G, H, I run by ASTRA on the integrated stack, plus a real Studio chat with real entitlement in a browser.

## Gates

| Gate | Target | Status | Evidence |
|------|--------|--------|----------|
| G1 scaffold green | H1 | PASSED at H0:20 | typecheck 8/8 packages, lint clean, tests 9/9 (contracts 5, api 4 incl. real PostgreSQL + Redis), build api (SWC) + web (next build); API booted on :4000 and served /api/meta and /health/ready; worker entrypoint booted |
| G2 vertical slice + tests C D E J | H5 | PASSED at ≈H1:15 | Slice run by ASTRA over real HTTP on :4000/:3000 after scripts/start.ps1: top-up 3,000,000 TOMAN → 10.000000000 USD credited once (also under 8 parallel approvals), API key, streaming /v1/chat/completions, charged 0.000029400 = wallet decrease, reserved 0, reconciliation 0 differences; C, D, E (50×8 parallel), J checked by hand; Overview/Billing/API Access/People/Studio opened in a browser against the real API. Details in QA_REPORT.md |
| G3 P0 complete + tests A B F G H I | H11 | pending | |
| G4 P1 features | H17 | pending | |
| G5 integrated, feature freeze | H20 | pending | |
| G6 final acceptance | H24 | pending | |

## Active agents

| Name | Agent ID | Current task | Started | Status |
|------|----------|--------------|---------|--------|
| ORION (opus) | acafe2ea1f59e82f5 | Idle until ASTRA calls for migration 3 (dry run is additive); then support and hardening from G3 findings | — | Wave 3 accepted ≈H1:20 (see git log) |
| TERRA (opus) | a2f8fd7a51f0e5163 | Wave 3: atomic audit via { transaction }, budget/refund rule, low-balance alerts, CSV export, financial reports, minimum price guard, volume discounts, dispatch-aware sweeper | H1:12 | running (Wave 2 accepted, commit 6383cb7) |
| NOVA (opus) | a110756eda10c8b1a | Wave 3: provider adapters (Anthropic, Gemini), /v1/responses, media capabilities (contract 0.1.4), batch, ops data for LUNA; fixes 1–7 reported done | H1:14 | running (Wave 2 accepted, commit 17a318b) |
| ATLAS (sonnet) | aa9c39e6c26a4b5a6 | Next: README/docs/api-examples, Test K browser suite, Test L perf harness | H1:20 | phase 2 accepted (commit 5c59bcc); next brief being sent |
| SOL (sonnet) | af0582638dc4316ae | Real-entitlement tests, next build, history trimming, stopped-answer cost; then compare, assistants, knowledge base/RAG, media studios | H1:12 | running (Wave 1 accepted, commit adf55e4) |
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

- EXPOSURE INCIDENT (≈H1:20, reported by SOL): SOL's `next dev` on port 3110 listened on all interfaces for a few minutes because the command in CLAUDE.md (written by ASTRA) had no `--hostname`. Stopped by SOL; CLAUDE.md command fixed to `--hostname 127.0.0.1`; no listener on 0.0.0.0 for project ports at H1:22 (netstat). Other engineers who used the old command before LUNA pinned the package scripts may have done the same. Owner informed.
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
2. `muxai_dev` has migrations `init` and `wave2` applied and is seeded. The working tree is AHEAD of the migrations again (billing alert_level and volume discounts, core deletion timestamps, studio omitted_messages, gateway ai_models.media, more to come). A THIRD migration is needed before the next `start.ps1` on `muxai_dev`: when ORION, TERRA, NOVA and SOL report Wave 3 schemas settled, message ORION to cut it (dry run first, upgrade proof on a populated wave2 database), read the SQL, `pnpm db:migrate`. Until then tests use `test-db.mjs <name> --push`.
3. Review each incoming Wave 3 report per 03-agent-plan §9; commit only that engineer's paths. LUNA's interim Wave 2 work (People, budgets, subscriptions, admin screens) is in the tree, uncommitted, with 3 lint errors in progress.
4. Gate G3: start the stack (`scripts/start.ps1`), run `scripts/verify.ps1` and the Playwright `startup` project (Test A, incl. stop/start and balance comparison), re-run isolation (B), billing F and G, gateway H, limits I on a fresh database, and by hand in a browser: Studio chat as the seated funded member (allowance consumed, wallet unchanged, streaming visible), failover before/after first content, a rate limit hit. Record in QA_REPORT.md.
5. After G3: tell LUNA to verify every screen against the real API (web port 3100, API port 3102, database `muxai_test_luna` seeded with `MUXAI_AGENT=luna`).
6. OWNER DECISION PENDING: `.data/atlas space test/` (ATLAS's clean-install copy, ~1.8 GB, git-ignored) — deletion by ATLAS was blocked by the permission system; ASTRA must not delete it without the owner's explicit approval.
