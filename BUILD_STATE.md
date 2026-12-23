# BUILD_STATE

Concise and current. Update after every integration milestone and before context compaction.

## Clock

- Actual start: 2026-12-23 03:16 Asia/Tehran (+03:30) = 2026-12-22T23:46:28Z
- Hard deadline (start + 24h): 2026-12-24 03:16 Asia/Tehran = 2026-12-23T23:46Z
- Feature freeze (start + 20h): 2026-12-23 23:16 Asia/Tehran = 2026-12-23T19:46Z
- Elapsed at last update: ≈H5:05 (04:51Z). Final acceptance in progress on a freshly reset `muxai_dev` (clean start from nothing at 04:26Z, HEAD cb3d6ce). Done and recorded in QA_REPORT: quality gate, Test L, clean start + verify 11/0/0, Playwright 59 passed, examples, C D E F G H I J by hand, failover, hostile input, SDKs, key spending limit, CSP walk, Test K browser pass. Integration stack RUNNING on 3000/4000 (built BEFORE LUNA's fix 9cd478e — rebuild needed). ATLAS is investigating a reported intermittent first-run seed failure on its own database — do NOT stop the data services until it reports.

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

Final acceptance (G6) under way, far ahead of the clock. Contracts 0.1.12, five migrations. Remaining, in order: (1) ATLAS's report on the seed flake → review, run, commit; (2) Test A part 2: `node .local/snapshot.mjs` before → `scripts/stop.ps1 -Services` → `scripts/start.ps1` (rebuilds with 9cd478e) → snapshot after, compare; sign-in survives; (3) backup/restore rehearsal while stopped (copy `.data`, `storage`, `.env` inside the repo scratch, damage/restore, start, reconcile) and record that `docs/operations.md` says restore was not exercised → ATLAS updates the sentence if it works; (4) final `pnpm typecheck && pnpm lint && pnpm test && pnpm build` on HEAD; (5) final reset of `muxai_dev` + clean start so the delivered demo data is pristine (the current database holds ASTRA's test providers, keys, conversations), `verify.ps1`, full Playwright, commit fresh `docs/screenshots/acceptance`; (6) QA_REPORT: acceptance table A–L final, quality gates per module, feature status matrix from `.local/feature-matrix.md` (resolve the TO CONFIRM rows: all confirmed in the browser except backup/restore which waits for step 3), performance summary, screenshots list, defect 27 row; (7) final report in Persian per SPEC §25. Decide then whether to leave the stack running for the owner (say so in the report).

## Gates

| Gate | Target | Status | Evidence |
|------|--------|--------|----------|
| G1 scaffold green | H1 | PASSED at H0:20 | typecheck 8/8 packages, lint clean, tests 9/9 (contracts 5, api 4 incl. real PostgreSQL + Redis), build api (SWC) + web (next build); API booted on :4000 and served /api/meta and /health/ready; worker entrypoint booted |
| G2 vertical slice + tests C D E J | H5 | PASSED at ≈H1:15 | Slice run by ASTRA over real HTTP on :4000/:3000 after scripts/start.ps1: top-up 3,000,000 TOMAN → 10.000000000 USD credited once (also under 8 parallel approvals), API key, streaming /v1/chat/completions, charged 0.000029400 = wallet decrease, reserved 0, reconciliation 0 differences; C, D, E (50×8 parallel), J checked by hand; Overview/Billing/API Access/People/Studio opened in a browser against the real API. Details in QA_REPORT.md |
| G3 P0 complete + tests A B F G H I | H11 | PASSED at ≈H1:45 | verify.ps1 11/0/0; Playwright startup 6 passed; F, G, H (core), I by hand over real HTTP with reconciliation 0 differences; Studio chat in the browser on the seat allowance; stop/start snapshot of all 56 tables identical; identity+isolation+billing 309 passed / 1 failed (route net on 18 unreviewed Studio routes still being built); lint clean. Open at the gate: one typecheck error in a NOVA test in progress; data services were not restarted. Details in QA_REPORT.md |
| G4 P1 features | H17 | PASSED at ≈H2:30 | typecheck 9/9 packages, lint clean, `pnpm test`: contracts 6, ui 9, billing 47, gateway 211, web 22, api 619 passed + 1 skipped (fresh four-migration database); `pnpm build` ok; on a reset and reseeded `muxai_dev`: verify.ps1 11/0/0, full Playwright suite 54 passed (fa/en, desktop/mobile); browser pass by ASTRA in fa and en as operator, workspace admin, member (mobile width) and reseller against the real API. Details in QA_REPORT.md |
| G5 integrated, feature freeze | H20 | pending | |
| G6 final acceptance | H24 | pending | |

## Active agents

| Name | Agent ID | Current task | Started | Status |
|------|----------|--------------|---------|--------|
| ORION (opus) | acafe2ea1f59e82f5 | none | — | idle; operator notifications + migration 5 committed 20ffff9 (flake explained: test-only, 4 + 6 green combined runs) |
| TERRA (opus) | a2f8fd7a51f0e5163 | none | — | idle; plan tools + allowance alerts committed (3d10718) |
| NOVA (opus) | a110756eda10c8b1a | none | — | idle; f1e78ce, 353a110, Persian demo image caption 739961c |
| SOL (sonnet) | af0582638dc4316ae | none | — | idle; plan tools 9cf6428, image attachment per model + locked composer 5b046bd |
| LUNA (sonnet) | a7d13c003291184d0 | none | — | idle; signed Persian amounts fix committed 9cd478e |
| ATLAS (sonnet) | aa9c39e6c26a4b5a6 | Reproduce and explain the intermittent first-run failure of the demo seed reported by LUNA (own database `muxai_test_atlas`, ≥12 loops) | ≈H5:00 | running; docs for operator notifications committed 004da72 |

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
- `muxai_dev` was reset and reseeded at ≈02:06Z; since then it holds one Playwright run (e2e invitees, keys, top-ups, reseller transfers): reset and reseed once more before final acceptance. The `pgboss` schema was not dropped by the reset, so System health shows one failed `identity.purge` job from 00:59Z (table missing before migration wave3 was applied) — a stale record, not a current defect.
- PORT SLIP (ATLAS, ≈H2:00, self-reported): one `start.ps1` run without port arguments briefly ran ATLAS's stack on 3000/4000; stopped at once by ATLAS. No other stack was running there.
- Member overview: "Your requests, 30 days" and "Your spend" count wallet-funded requests only (10) while the same member also made 7 allowance-funded Studio requests; the two meters are each correct (budget 9,958,000 = wallet usage, allowance 14,732,000 = subscription usage) but the request count should say what it covers. Open with TERRA/LUNA.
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

- ≈H3:50 EXCEPTION to the schema freeze: migration 5 (`platform_notifications`) approved for ORION — `notifications.workspace_id` nullable (NULL = platform notification for an operator) plus a partial unique index. Reason: an operator without a workspace (the normal case in live mode) could receive no notification at all, so SPEC §10 low-balance warnings could not be delivered. Not applied to muxai_dev until final acceptance.
- ≈H3:55 Studio rule: resource lookup (404) precedes seat and plan-tool checks; listing, reading, downloading, sharing and deleting one's own data never needs a seat (SPEC §19 deletion controls).
- ≈H3:55 contracts 0.1.12: provider events carry providerName and occurredAt; low balance is re-published per watch run, subscribers dedupe on occurredAt.
- ≈H3:40 Feature inventories from ORION, TERRA, NOVA, SOL (saved in `.local/inventory/*.md` and the agent logs) showed gaps; hardening round started instead of only reporting them.
- ≈H3:40 Plan `tools` gets real meaning: vocabulary `PLAN_TOOLS` (assistants, knowledge, image, audio, video; contracts 0.1.11); chat, playground and comparison belong to every plan; enforced on the server by Studio. Reason: the field was stored and shown but enforced nowhere (no-fake-functionality rule).
- ≈H3:40 `TRUSTED_PROXY_HOPS` (config, default 0) because with `trustProxy: false` every client behind a reverse proxy shares one address in sign-in limits and audit.
- ≈H3:40 No idempotency key on synchronous /v1 requests: responses are never stored, so a replay cannot be answered; documented, a client retry is a new charged request.
- ≈H3:40 Gemini-compatible endpoints stay on `/v1beta` only (no `/v1` alias): clients must pin `v1beta` (documented).
- ≈H3:43 Live mode accepts only public HTTPS upstreams (SSRF rule), so a self-hosted OpenAI-compatible server on a private address cannot be connected in live mode. Kept; goes into the final report as a limitation.
- Audit entries are written inside the business transaction (`AuditPort.record(entry, { transaction })`, contract 0.1.3); the earlier "audit after commit" rule is withdrawn.
- Workspace deletion never moves money: the wallet closes, credit stays a liability until an operator refund or adjustment; confirmation requires `acknowledgeCredit`.
- API keys get 401 (not 404) on session-only routes.
- Plain members do not see the workspace wallet balance (SPEC §4: members access only permitted resources; admins review transactions). `GET /api/billing/wallet` admin-only; member overview carries own spend, budget and allowance only.
- No `WORKSPACE_DELETED` billing error code: it would touch two other domains for a case users cannot reach.
- `.local/**` (git-ignored scratch) is excluded from ESLint.

- Outgoing mail (decided ≈H2:50): optional SMTP channel behind MAIL_DRIVER (default none = unchanged behaviour). Reason: without it a live installation cannot deliver a password reset. Verified against a local SMTP sink only; no real mail server is contacted from this machine.
- docs/api-reference.md is written by NOVA (gateway owner) instead of ATLAS: the compatibility gaps are only known from the adapter code.

## Test results (latest run only; history lives in QA_REPORT.md)

- ≈03:10Z by ASTRA on a fresh `muxai_test_astra`: `test/billing test/isolation` 23 files / 271 passed; `packages/billing` 47; `pnpm typecheck` clean; eslint clean. Earlier the same hour: gateway 214, `test/gateway test/limits` 131, scaffold + identity + isolation 237.
- G4 run ≈02:10Z by ASTRA (`.local/g4-run.txt`): `pnpm typecheck` 9/9 packages; `pnpm lint` clean; `pnpm test`: contracts 6, ui 9, billing 47, gateway 211, web 22, api 619 passed + 1 skipped (manual demo server), 0 failed; `pnpm build` ok (API 198 files, web 57 static pages).
- ≈02:10Z on the reset `muxai_dev`: `scripts/verify.ps1` 11 passed, 0 failed, 0 skipped; Playwright full suite 54 passed in 1.6 min.
- ≈02:17Z after ORION's create-operator: scaffold + identity + isolation 21 files, 213 passed, 0 failed (fresh `muxai_test_astra`); api and contracts typecheck clean; eslint on the touched paths clean; the command run by hand (created → exit 0, duplicate e-mail → 1, short password → 1, password as argument → 1).

## Next executable actions

State at 03:30Z (≈H3:44). HEAD after this commit. Integration stack STOPPED (stop.ps1); data services running.
muxai_dev is dirty (old runs) and must be reset (drop schemas public AND pgboss) before final acceptance.
muxai_test_live holds the live-mode check (operator owner@live.muxai.test, password in .local/live-op.txt).

1. Hardening round (all six engineers, see Active agents). On each report: read the critical code, run the
   suites named in the report on muxai_test_astra, typecheck, lint, commit that engineer's paths only.
   After SOL + NOVA + ATLAS: tell SOL the demo vision model exists (image attachment browser check).
   After ORION: tell LUNA notification type names if message keys are needed; tell ATLAS to document.
   Queued for LUNA: defect 22 (demo provider kind preselected in live mode).
2. Final acceptance A–L by ASTRA when the round is committed and engineers are idle:
   reset muxai_dev; scripts/start.ps1 (rebuild); verify.ps1; full Playwright (commit fresh
   docs/screenshots/acceptance); API examples; .local/g2-manual.mjs, g3-manual.mjs, h-failover*.mjs,
   adversarial.mjs; SDK scripts .local/sdk-compat/run.mjs + run.py; API key with a spending limit run to
   refusal by hand (no end-to-end test exists); pnpm typecheck && pnpm lint && pnpm test && pnpm build;
   tests/perf/run.mjs (Test L; muxai_test_perf, MUXAI_AGENT=perf, main stack stopped);
   restart incl. data services with .local/snapshot.mjs before/after (Test A); backup/restore rehearsal;
   clean-configuration start (drop schemas, stop -Services, move .env aside, start.ps1, verify.ps1);
   Test K browser pass: operate the Studio controls SOL marked "rendered, never operated" (rename, delete,
   regenerate, reopen history, copy, playground controls, calculator, document delete, downloads, audio
   playback), image attachment, plan-tool restriction, dark mode, fa + en, 375 + 1440.
3. Complete QA_REPORT.md: acceptance table A–L, quality gates per module, feature status matrix (from the
   inventories + my checks), provider verification, performance, screenshots, remaining work + deployment
   checklist.
4. G5 freeze at 19:46Z. Final report to the owner in Persian per SPEC §25. Stop the stack at the end.

Do not delete .data\atlas space test\ (owner was asked once; no answer; do not ask again).
