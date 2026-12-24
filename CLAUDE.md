# MuxAI — Project Operating Manual

Loaded into every Claude Code session and every subagent in this repo. Keep it short and current.

## What this is

MuxAI is a multi-tenant enterprise AI access platform (prepaid API credits + workspace
subscriptions). Phase 1 (the MVP, `docs/SPEC.md`) is complete and tested. Phase 2 adds the Supply
Orchestrator (`docs/SUPPLY_SPEC.md`) and commercial hardening on top of it, without rebuilding
anything. It runs locally on Windows.

## Read order

1. `BUILD_STATE.md` — where the build is. If it has a start time, RESUME. Never redo completed work.
2. `docs/SPEC.md` — the owner's requirements, verbatim. Source of truth for WHAT to build.
   Read the sections your task names. Never paste the spec into prompts or reports.
3. `docs/planning/` — decisions on HOW:
   - `01-analysis-and-decisions.md` — scope tiers, resolved ambiguities, environment risks
   - `02-architecture.md` — stack, repo layout, module boundaries, security design
   - `03-agent-plan.md` — team, file ownership, waves, gates, review protocol
   - `04-contracts.md` — shared interfaces every module builds against
   - `05-financial-rules.md` — ledger, reservation, pricing, subscription rules + test vectors
   - `06-acceptance-map.md` — acceptance tests A–L mapped to owners and evidence

4. Phase 2: `docs/SUPPLY_SPEC.md` (verbatim requirements) and `docs/planning/phase2/`:
   - `S01-review-and-decisions.md` — Phase 1 review, authorization rules, resolved ambiguities
   - `S02-supply-architecture.md` — domain layout, entities, request flow, routing, health
   - `S03-agent-plan.md` — Phase 2 team, ownership, waves, gates
   - `S04-contracts.md` — supply ports, vocabulary, HTTP surface, synthetic supplier protocol
   - `S05-capacity-rules.md` — quota engine and capacity reservations + test vectors
   - `S06-subscription-accounting.md` — fixed-cost accounting and unit economics + test vectors
   - `S07-acceptance-map.md` — Tests 1–16 and release-candidate gates
   - `S08-commercial-hardening.md` — what a commercial release still needs
5. Results: `docs/SUPPLY_QA_REPORT.md` (Phase 2 evidence, defect log, changes to tests) and
   `docs/COMMERCIAL_READINESS.md` (what is verified, what is blocked and by what, known limits,
   what a real supplier must provide, steps before commercial activation).

6. Phase 3 (GLM, DeepSeek, Qwen, Kimi supply): `docs/PHASE3_SPEC.md` (verbatim requirements) and
   `docs/planning/phase3/T01-plan.md` (decisions D-P3-1 to 11, ownership, waves, acceptance map).
   Supplier profiles: `packages/contracts/src/supply-profiles.ts`, registry in
   `packages/gateway/src/supply/profiles/`.

Precedence: `SPEC.md`, `SUPPLY_SPEC.md` and `PHASE3_SPEC.md` > planning docs > personal preference. ASTRA may overturn a planning
decision when verification shows it is wrong, and must log it in `BUILD_STATE.md`.

## Team and models (hard rule)

| Name  | Role                                   | Model  |
|-------|----------------------------------------|--------|
| ASTRA | Orchestrator, reviewer, QA lead — the main session | Fable |
| ORION | Backend core, auth, workspaces, migrations | opus |
| NOVA  | AI gateway, providers, routing, rate limits | opus |
| TERRA | Ledger, wallets, billing, pricing, subscriptions | opus |
| VEGA  | Supplier capacity engine, concurrency, adversarial testing (Phase 2) | opus |
| LUNA  | Design system, brand, web app, admin UI, i18n | sonnet |
| SOL   | AI Studio (chat, playground, RAG, media) | sonnet |
| ATLAS | Docker, Windows scripts, seed, CI, e2e, docs | sonnet |

- Delegate only with the `Agent` tool, `subagent_type` = one of the seven names in
  `.claude/agents/`, AND an explicit `model` argument (`opus` or `sonnet`) matching this table.
- Never use Haiku. Never use built-in or implicit-model agents (`Explore`, `Plan`,
  `general-purpose`, `claude`, `claude-code-guide`, `web-fetch`).
- Engineers do not spawn subagents.
- Continue an existing engineer with `SendMessage` (agent name or ID) instead of spawning a new
  one. Spawn a fresh instance only when its context is exhausted; it resumes from
  `docs/agent-logs/<NAME>.md`.
- No silent model substitution. If a model is unavailable or the runtime falls back to another
  model, record it in `BUILD_STATE.md` and tell the owner.
- Never claim an agent ran, or a test passed, unless it did.

## Language

Owner communication: Persian. Everything in the repo (code, comments, commits, docs, schemas,
API): English. Product UI: Persian (default, RTL) and English (LTR).

## Non-negotiables

- Money: integer nano-USD (`bigint`) end to end. No floating point for money, anywhere.
- Ledger is append-only and balanced. Corrections are compensating entries, never edits.
- Every billable request: reserve → execute → settle exactly once → release remainder.
- Workspace isolation is enforced on the server in every query, job, cache key, file and export.
- Secrets never reach the frontend, logs, API responses, exports, fixtures or git.
- No fake functionality: a visible control works or shows an honest unavailable state.
  No hardcoded analytics. Demo media and demo responses are always labelled as demo.
- LIVE mode never falls back to demo responses.
- Supplier capacity is used only under an approved agreement that covers the request, only
  with supplier-documented programmatic credentials, and never to get around a supplier's
  limit or enforcement decision. Portal passwords and session tokens are never stored or used.
- A fixed subscription expense is recorded once; serving a request never books it again.
- A failing check is fixed, not skipped, weakened or deleted.

## Shared-tree rules (everyone works in ONE working tree)

- Edit only paths you own (`docs/planning/03-agent-plan.md`). Anything else goes in your
  report under "Integration requirements".
- Git: only ASTRA runs state-changing git commands. Engineers never commit, stash, checkout,
  reset, restore or clean. `git status` / `git diff` are fine.
- Dependencies: add them only to your own package's `package.json`. Installing is serialized
  with a lock directory: `mkdir .locks/install` (fails if held) → install → `rmdir .locks/install`.
  If the lock is held more than 10 minutes, report it; do not break it. List every added
  dependency (name, version, licence, reason) in your report.
- Prisma: each domain edits only its own file in `packages/database/prisma/schema/`. Leave the
  schema valid after every edit (`prisma validate`). Only ORION creates migrations.
  `prisma generate` runs under `mkdir .locks/prisma`.
- Databases: the shared dev database is migrated by ORION and reset only by ASTRA. For your own
  integration tests use your own database `muxai_test_<name>` and Redis key prefix `<name>:`.
- Ports: 3000 (web) and 4000 (api) belong to ASTRA's integration runs. Engineers use:
  ORION 4100–4109, NOVA 4110–4119, TERRA 4120–4129, SOL 4130–4139 and 3110–3119,
  LUNA 3100–3109, ATLAS 4140–4149 and 3120–3129, VEGA 4150–4159. The synthetic supplier uses
  4500 in ASTRA's integration runs; engineers run their own copy on a port from their range.
- `apps/web` build output: set `NEXT_DIST_DIR=.next-<name>` for your own dev/build runs.
- Stop only processes you started. Never kill by image name or port you do not own.

## Safety boundaries

No system-wide installs, no machine or security setting changes, no public exposure of any
port, no paid provider requests, no deployment, no deleting files outside this repo.

## Report format (every engineer, every task)

```
## <NAME> report — <task title>
Work completed:
Files modified:
Dependencies added:
Tests executed (exact commands):
Actual results (pass/fail counts, failures quoted):
Known limitations:
Integration requirements (what others must change or call):
```

Append the same summary to `docs/agent-logs/<NAME>.md`. A report is a claim; ASTRA verifies it.

## Deviations from the planning pack (decided in Wave 0 — these win over docs/planning and the agent definitions)

- **No Docker, WSL, PostgreSQL or Redis on this machine.** Data services are project-local:
  PostgreSQL 18 from the `embedded-postgres` npm binaries (127.0.0.1:54320, data in `.data/`) and
  Microsoft Garnet 2.2.14 as the Redis-compatible server (127.0.0.1:63790, run with the installed
  .NET 10 runtime from `.tools/garnet`). Start/stop: `pnpm services:start` / `pnpm services:stop`.
  They are already running; do not stop them. `compose.yaml` remains a deliverable but cannot be
  tested here.
- **Garnet has no Redis streams, so BullMQ cannot run on it.** Lua scripts (EVAL), strings, hashes,
  sorted sets and expiry work and are verified. Background jobs go through the `JobRegistry` port
  (`@muxai/contracts`, token `JOB_REGISTRY`); the default driver is pg-boss on PostgreSQL
  (`QUEUE_DRIVER=pg`). Never import `bullmq` or `pg-boss` in domain code. Do not use Redis streams,
  pub/sub-dependent logic or modules; keep Redis to counters, Lua and short-lived caches.
- **No separate `apps/worker`.** The worker is a second entrypoint of the same codebase:
  `apps/api/src/worker.ts` (ATLAS). Job handlers live in `apps/api/src/domains/<domain>/jobs/**`
  (the domain owner) and are registered through `JobRegistry`; they execute only when
  `PROCESS_ROLE` is `worker`. Wherever a document says `apps/worker/src/jobs/<domain>`, read this path.
- **Per-domain HTTP DTO files** `packages/contracts/src/http/<domain>.ts` are owned by the backend
  domain owner (identity → ORION, billing → TERRA, gateway → NOVA, studio → SOL, ops → ATLAS).
  Everything else in `packages/contracts` stays ASTRA-only: propose changes in your report.
- **`apps/api/src/common/jobs/**`** (JobRegistry drivers) belongs to ATLAS; the rest of `common/` to ORION.
- No pgvector (not in the embedded binaries): vectors are plain arrays scored in process.

## Code conventions (hard rules — the build breaks otherwise)

- ESM everywhere (`"type": "module"`), Node 24, TypeScript 6.0 strict, pnpm 12 workspace.
- **Relative imports carry the `.ts` extension** (`import { x } from './x.ts'`). `tsc` is typecheck-only.
- `packages/*` export TypeScript **source** (`exports: ./src/index.ts`) and are executed by Node's
  type stripping, so inside `packages/contracts`, `config`, `billing`, `gateway`: erasable syntax
  only — no `enum`, no `namespace`, no constructor parameter properties, no decorators — and
  `import type` for every type-only import (`verbatimModuleSyntax`).
- `apps/api` is compiled by SWC (decorators + metadata). There, classes injected through
  constructors must be imported as values, never with `import type`. Inject ports and
  infrastructure with `@Inject(TOKEN)`.
- Inside a database transaction only its handle (`tx`) may query. A call into another service or
  port from inside a transaction passes the handle (`{ transaction }`) or moves before/after the
  transaction: a second pool connection taken inside a transaction can starve the pool.
- Lock order, so that transactions wait for each other and never deadlock. Identity
  (`apps/api/src/domains/identity/database.ts`): workspaces in ID order, then users in ID order,
  then everything that belongs to them. Supply inventory (`inventory/limits-in-force.service.ts`):
  account row, group links (`lockGroupLinks`), providers, identity, counters (all in one call),
  group row. Supply expense book: `lockForEntry` from `economics/expense-book.ts` before reading
  what the entry depends on. A serialization failure or deadlock answers 409 `CONCURRENT_CHANGE`;
  an answer never says nothing changed when something did.
- `packages/billing/test/money-guard.test.ts` scans `packages/billing/src`,
  `apps/api/src/domains/billing` and `apps/api/src/domains/supply/economics`: no `Math.*`,
  `Number`, `parseInt` or `parseFloat` there, also not for time arithmetic. Run
  `pnpm --filter @muxai/billing test` with every change under those directories.
- Second factor (`@RequireSecondFactor`, `apps/api/src/common/auth`): a route is guarded when it
  moves or grants money or credit, sets a price or margin, exposes or changes a credential or key,
  puts supplier capacity into service, gives a person rights over a workspace or operator rights,
  hands a workspace to another party, or starts again something that was stopped for protection.
  Stopping, taking away and reading stay open and must work at once. The predicate reads the raw
  body: only the exact stopping value or an absent field is open, odd values count as asking.
  Every state-changing route has an entry in `apps/api/test/supply/adversarial/route-classes.ts`
  (VEGA) with bodies that must ask and bodies that must not; a new route without one is a defect.
  Web edit forms send only the fields that changed (`changesOnly` on `ActionDialog`).
- A test never depends on the real time of day: a quota window, a term or a notification day is
  anchored to the test's own start, never read as "the current one" after a clock advance.
- Dependency versions shared across packages come from the `catalog:` in `pnpm-workspace.yaml`.
- No package-level ESLint config. `no-explicit-any`, `no-console` (except warn/error) and unused
  variables are errors.
- Server configuration is read only through `loadEnv()` from `@muxai/config`. New variables are
  requested in your report (ASTRA owns the schema and `.env.example`).
- API tests boot the Nest app in process (`Test.createTestingModule` + `app.inject`), see
  `apps/api/test/scaffold.test.ts`. Put tests under `apps/api/test/<area>/`.

## Commands

Run from the repository root unless stated.

| Purpose | Command |
|---|---|
| Install (under the install lock) | `mkdir .locks/install && pnpm install; rmdir .locks/install` |
| Data services | `pnpm services:start` · `pnpm services:status` · `pnpm services:stop` (ASTRA only) |
| Typecheck everything / one package | `pnpm typecheck` · `pnpm --filter @muxai/api typecheck` |
| Lint | `pnpm lint` (or `pnpm exec eslint <paths>`) |
| Unit + integration tests | `pnpm test` · `pnpm --filter @muxai/billing test` · `pnpm --filter @muxai/api exec vitest run test/billing` |
| Build | `pnpm build` (api: SWC to `dist/`; web: `next build`) |
| Prisma validate / generate (under `.locks/prisma`) | `pnpm --filter @muxai/database run validate` · `mkdir .locks/prisma && pnpm db:generate; rmdir .locks/prisma` |
| Create a migration (ORION only) | `pnpm --filter @muxai/database exec prisma migrate dev --name <name>` |
| Apply migrations to the shared dev DB (ORION, ASTRA) | `pnpm db:migrate` |
| Private test database | `node packages/database/scripts/test-db.mjs <name>` → prints the URL of `muxai_test_<name>` with migrations applied (`--push` before the first migration exists) |
| Run API for yourself | `MUXAI_AGENT=<name> API_PORT=<your port> DATABASE_URL=<your test db> REDIS_KEY_PREFIX=<name>: pnpm dev:api` |
| Run web for yourself | `NEXT_DIST_DIR=.next-<name> pnpm --filter @muxai/web exec next dev --hostname 127.0.0.1 --port <your port>` (always pass `--hostname 127.0.0.1`: Next listens on all interfaces by default, which is public exposure) |
| Integration run (ASTRA only) | API on 4000, web on 3000 |

Integration tests: set `DATABASE_URL` to your private test database and `REDIS_KEY_PREFIX=<name>:`
in the test's environment (for example in a vitest `globalSetup` or on the command line). Never run
destructive tests against `muxai_dev`.

One heavy suite at a time on this machine: two side by side give false failures (timeouts, real-time
assertions). The full gate (`pnpm typecheck`, `pnpm lint`, prisma validate, `pnpm test` on a fresh
database, `pnpm build`) runs alone, with the integration stack stopped, and takes about 25 minutes.
The economics suites assert exact totals over an append-only book: they need a fresh database.
Chaos, soak and performance scripts (`tests/chaos`, `tests/perf`) are run by hand, one after another.
