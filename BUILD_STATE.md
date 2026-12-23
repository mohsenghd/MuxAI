# BUILD_STATE

Concise and current. Update after every integration milestone and before context compaction.

## Clock

- Actual start: 2026-12-23 03:16 Asia/Tehran (+03:30) = 2026-12-22T23:46:28Z
- Hard deadline (start + 24h): 2026-12-24 03:16 Asia/Tehran = 2026-12-23T23:46Z
- Feature freeze (start + 20h): 2026-12-23 23:16 Asia/Tehran = 2026-12-23T19:46Z
- Elapsed at last update: ≈H2:25 (02:10Z). Wave 3 and its follow-ups accepted for ORION, TERRA, NOVA, SOL, LUNA (first round); migration wave4 applied; G4 run in progress.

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

Wave 3 complete for the API domains; LUNA and ATLAS on their follow-up rounds. Four migrations (init, wave2, wave3, wave4) are applied to `muxai_dev`; the schema is frozen (no change without ASTRA). Contracts at 0.1.9. The integrated stack is STOPPED (data services up). Next: gate G4 (typecheck, lint, all tests, build on a fresh migrations database; browser pass by ASTRA in fa and en against the real API), then Wave 4 integration and G5.

## Gates

| Gate | Target | Status | Evidence |
|------|--------|--------|----------|
| G1 scaffold green | H1 | PASSED at H0:20 | typecheck 8/8 packages, lint clean, tests 9/9 (contracts 5, api 4 incl. real PostgreSQL + Redis), build api (SWC) + web (next build); API booted on :4000 and served /api/meta and /health/ready; worker entrypoint booted |
| G2 vertical slice + tests C D E J | H5 | PASSED at ≈H1:15 | Slice run by ASTRA over real HTTP on :4000/:3000 after scripts/start.ps1: top-up 3,000,000 TOMAN → 10.000000000 USD credited once (also under 8 parallel approvals), API key, streaming /v1/chat/completions, charged 0.000029400 = wallet decrease, reserved 0, reconciliation 0 differences; C, D, E (50×8 parallel), J checked by hand; Overview/Billing/API Access/People/Studio opened in a browser against the real API. Details in QA_REPORT.md |
| G3 P0 complete + tests A B F G H I | H11 | PASSED at ≈H1:45 | verify.ps1 11/0/0; Playwright startup 6 passed; F, G, H (core), I by hand over real HTTP with reconciliation 0 differences; Studio chat in the browser on the seat allowance; stop/start snapshot of all 56 tables identical; identity+isolation+billing 309 passed / 1 failed (route net on 18 unreviewed Studio routes still being built); lint clean. Open at the gate: one typecheck error in a NOVA test in progress; data services were not restarted. Details in QA_REPORT.md |
| G4 P1 features | H17 | pending | |
| G5 integrated, feature freeze | H20 | pending | |
| G6 final acceptance | H24 | pending | |

## Active agents

| Name | Agent ID | Current task | Started | Status |
|------|----------|--------------|---------|--------|
| ORION (opus) | acafe2ea1f59e82f5 | none | — | idle; all work committed (b66ce5f) |
| TERRA (opus) | a2f8fd7a51f0e5163 | none | — | idle; all work committed (profit by route commit) |
| NOVA (opus) | a110756eda10c8b1a | none | — | idle; follow-up committed (9740389) |
| SOL (sonnet) | af0582638dc4316ae | none | — | idle; follow-up committed (a38cb90) |
| LUNA (sonnet) | a7d13c003291184d0 | Copy defects (percent digits, per-million wording, sidebar height, dates), activity figures, expectedCredit, provider kind labels and dynamic credential fields, pending-cost rows, member/admin usage reports, media model form, localisation completeness test, unexercised states | ≈H2:10 | running (first round committed, b217192) |
| ATLAS (sonnet) | aa9c39e6c26a4b5a6 | Phase 3 items 5-7: Test L perf harness, README (en) and Persian quick start, API examples (uses the openai SDK as a devDependency of tests/examples), provider matrix, compose secrets, verify.ps1 database, full Playwright rerun | H1:43 | running (items 1-4 committed, 96b5f92) |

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

- EXPOSURE INCIDENT (≈H1:20, reported by SOL): SOL's `next dev` on port 3110 listened on all interfaces for a few minutes because the command in CLAUDE.md (written by ASTRA) had no `--hostname`. Stopped by SOL; CLAUDE.md command fixed to `--hostname 127.0.0.1`; no listener on 0.0.0.0 for project ports at H1:22 (netstat). Unknown whether anything connected. Owner informed. Must appear in the final report.
- No mail channel: invitation and reset links are returned to the inviter/operator (dev mailbox in demo mode); e-mail addresses are unverified. Accepted MVP limitation; must appear in the final report.
- Leftover `.data/atlas space test/` (ATLAS clean-install copy, ≈1.8 GB, ignored by git). ATLAS's deletion was blocked by the permission system; ASTRA did not delete it on ATLAS's behalf and asked the owner once (no answer). Do not delete, do not ask again unless the owner raises it.
- `muxai_dev` contains disabled leftovers of ASTRA's manual failover check (model `astra-failover-*`, two `ASTRA mock` providers and their routes, one extra disabled provider) and G2/G3 test data: reset and reseed it before final acceptance.
- Every vendor integration added in Wave 3 (Anthropic, Gemini, OpenAI images/transcription, presets, Azure OpenAI, Bedrock, Vertex, Gemini speech) is implemented but unverified: local mock only. Live video has no provider (demo only).
- Web copy defects open with LUNA: percent digits in fa, 'per million tokens' wording, sidebar height on long pages, date inputs in fa.
- Shared tree: a full test run while an engineer is mid-edit gives false failures (seen twice); gate runs are done while the API engineers are idle.
- Shared tree hazard: at 01:24Z the API could not boot for about a minute (NOVA mid-edit, provider injected before it was added to the module). NOVA told to make such edits atomic.
- `test/ops/seed.test.ts` failed once (file level) and passed on repeat; ATLAS could not reproduce, now uses a database and Redis prefix per run.
- A closed (deleted) workspace's wallet answers `WORKSPACE_SUSPENDED` with `details.deleted: true`; no separate `WORKSPACE_DELETED` code (decision, see below).
- Budget overshoot: requests already accepted can exceed a budget when a provider reports more than the reserved maximum; shown as `overLimit`, new requests refused (rule added to 05-financial-rules §7).
- Alert thresholds 70/90/100 % are fixed, not configurable (planning doc said configurable).
- Payments submitted before a workspace deletion can only be rejected; the operator returns that transfer outside the system.
- Restart check at G3 did not restart the data services (engineers were using them); do it at final acceptance.
- BullMQ cannot be verified on this machine (Garnet has no streams). compose.yaml and CI cannot be verified on this machine (no Docker).
- Every vendor adapter (OpenAI-compatible and native) is implemented but unverified against a real provider: no credentials, no paid requests.
- Low free RAM (~2.5–5 GB): engineers run one suite at a time.
- Login: 10 failed attempts lock an email for up to 15 minutes (anyone can trigger it) — accepted for the MVP, listed as a risk.
- Session CSRF secret is stored in clear in the sessions table (token itself is hashed) — acceptable for MVP; note in security review.
- DNS rebinding against custom provider base URLs is not defended (NOVA's destination guard checks the name at configuration time).

## Decisions after planning (ASTRA)

- Audit entries are written inside the business transaction (`AuditPort.record(entry, { transaction })`, contract 0.1.3); the earlier "audit after commit" rule is withdrawn.
- Workspace deletion never moves money: the wallet closes, credit stays a liability until an operator refund or adjustment; confirmation requires `acknowledgeCredit`.
- API keys get 401 (not 404) on session-only routes.
- Plain members do not see the workspace wallet balance (SPEC §4: members access only permitted resources; admins review transactions). `GET /api/billing/wallet` admin-only; member overview carries own spend, budget and allowance only.
- No `WORKSPACE_DELETED` billing error code: it would touch two other domains for a case users cannot reach.
- `.local/**` (git-ignored scratch) is excluded from ESLint.

## Test results (latest run only; history lives in QA_REPORT.md)

- ≈02:05Z by ASTRA on a fresh `muxai_test_astra` built from the four migrations (prefix `astra:`): complete API suite 58 files passed, 1 skipped; 619 tests passed, 1 skipped (manual demo server), 0 failed.
- packages/gateway 168 passed at NOVA Wave 3 (211 claimed after the follow-up; ASTRA's rerun is part of the G4 run), packages/billing 47, packages/contracts 6, web 20, ui 9.
- G4 run (typecheck + lint + `pnpm test`) started ≈02:10Z, output in `.local/g4-run.txt`.

## Next executable actions

1. If engineers are not running (session resumed): `pnpm services:start`, then re-brief LUNA and ATLAS from `docs/agent-logs/<NAME>.md` and the Active agents table above.
2. Read `.local/g4-run.txt`; if green, run `pnpm build`, then start the stack (`scripts/start.ps1 -SkipInstall`), `scripts/verify.ps1`, and do the browser pass (fa and en; operator, admin, member, reseller) against the real API. Record G4 in QA_REPORT.md and here.
3. Review ATLAS items 5-7 (run the perf harness and the API examples yourself on a private stack; read README and compose) and LUNA's second round (typecheck, lint, tests, build, screenshots); commit only their paths.
4. Before final acceptance: reset `muxai_dev` (ASTRA only) and reseed, since it holds G2/G3 and failover-check leftovers; restart including the data services for Test A.
5. Wave 4: every primary workflow in the browser, clean-configuration startup on Windows, triage defects to owners (ORION, TERRA, NOVA, SOL are idle and can be resumed with SendMessage by agent ID).
6. G5 at H20 (19:46Z) feature freeze; then final acceptance A–L, complete QA_REPORT.md (feature matrix, provider verification, performance, screenshots, deployment checklist) and the final Persian report per SPEC §25.
