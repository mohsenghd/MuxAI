# QA_REPORT

Owned by ASTRA. Only record what was actually executed. Quote real command output for failures.

Status vocabulary (SPEC §25): Verified locally · Verified with live integration ·
Implemented but unverified · Blocked · Deferred.

## Acceptance tests (SPEC §22)

| Test | Subject | Automated evidence | ASTRA manual check | Result | Date/time |
|------|---------|--------------------|--------------------|--------|-----------|
| A | Startup, persistence, no duplicate credit | | | not run | |
| B | Workspace isolation | | | not run | |
| C | Wallet funding 3,000,000 TOMAN → $10.00, double approval | | | not run | |
| D | Settlement 10.00 / 3.00 / 1.25 → 8.75, reservation 0 | | | not run | |
| E | Concurrent spending 1.00 vs 2 × 0.80 | | | not run | |
| F | Subscriptions | | | not run | |
| G | Reseller 100 / 30 / 4 → 70 / 26 / 96 | | | not run | |
| H | Gateway | | | not run | |
| I | Rate limits | | | not run | |
| J | Pricing 0.30 @ 40% → 0.50, history immutable | | | not run | |
| K | Browser experience fa + en, desktop + mobile | | | not run | |
| L | Performance 5 / 20 / 50 clients, 30+ workspaces | | | not run | |

## Quality gates per module

| Module | Typecheck | Lint | Unit | Integration (real PostgreSQL) | Build | E2E |
|--------|-----------|------|------|-------------------------------|-------|-----|
| packages/contracts | | | | | | |
| packages/billing | | | | | | |
| packages/gateway | | | | | | |
| packages/database | | | | | | |
| packages/ui | | | | | | |
| apps/api | | | | | | |
| apps/worker | | | | | | |
| apps/web | | | | | | |

## Critical code paths reviewed directly by ASTRA

| Path | Files read | Findings | Fixed in | Re-verified |
|------|-----------|----------|----------|-------------|
| Authentication and sessions | | | | |
| Authorization and workspace isolation | | | | |
| Ledger posting, reserve, settle, release | | | | |
| Payment approval idempotency | | | | |
| Migrations (SQL read line by line) | | | | |
| Provider cost and usage normalization | | | | |
| Routing and failover | | | | |
| Rate limiting | | | | |
| Secret handling and log redaction | | | | |
| File upload, download, CSV export | | | | |

## Defect log

| # | Found by | Reproduction | Cause | Assigned | Fix reviewed | Regression run |
|---|----------|--------------|-------|----------|--------------|----------------|

## Feature status matrix

ASTRA fills one row per SPEC feature with one status from the vocabulary above.

## Provider verification

No live provider request is claimed as verified without a successful authorized live call.
No paid request is made without the owner's permission.

## Performance results (Test L)

## Screenshots

Stored under `docs/screenshots/`; list file names and what each one proves.

## Remaining work and deployment checklist

## Gate evidence

### G1 — scaffold green (2026-12-23 03:36 Asia/Tehran, H0:20)

Commands run by ASTRA from the repository root:

- `pnpm typecheck` → 8 of 8 workspace packages Done, no errors.
- `pnpm lint` → exit 0, no warnings.
- `pnpm test` → contracts 5 passed; api 4 passed (liveness, readiness against real PostgreSQL 18 and Garnet, shared contracts at runtime, bigint round-trip through Prisma).
- `pnpm build` → api "Successfully compiled: 13 files with swc"; web "Compiled successfully" (Next.js 16.5.3, Turbopack).
- `node apps/api/dist/main.js` → `GET /api/meta` returned `{"data":{"mode":"demo","version":"0.1.0","zero":"0.000000000"}}`; `GET /health/ready` returned database ok, redis ok.
- `node apps/api/dist/worker.js` → all modules initialised, "[worker] started".

Spikes:

- Garnet 2.2.14: PING ok; atomic Lua fixed-window counter allowed exactly 5 of 20 parallel calls at limit 5; sorted-set Lua ok.
- BullMQ 6.9.0 on Garnet: FAILED — `ERR unknown command 'XREAD'` and `ERR Unknown Redis command called from script` (streams are not implemented). Decision: JobRegistry port with a pg-boss driver.

### ORION Wave 1 review (H0:42)

- Command (ASTRA, fresh database `muxai_test_astra` built with `test-db.mjs astra --push`): `DATABASE_URL=… REDIS_KEY_PREFIX=astra: pnpm --filter @muxai/api exec vitest run test/scaffold.test.ts test/identity test/isolation` → 6 files, 50 passed, 0 failed.
- Read line by line: `common/auth/principal.guard.ts`, `domains/identity/auth/identity-principal-resolver.ts`, `api-keys/api-key-verifier.ts`, `auth/session.service.ts`, `auth/auth.service.ts`, `auth/login-limiter.ts`, `common/security/{csrf,crypto}.ts`, `common/http/configure-app.ts`, `domains/identity/sql/01-core-constraints.sql`.
- Findings: no defect requiring a fix. Noted risks: per-email login lockout can be triggered by a third party; CSRF secret stored unhashed; state-changing requests without an Origin header are accepted when the CSRF token is valid (non-browser clients).

### TERRA Wave 1 review (H0:41)

- `pnpm --filter @muxai/billing test` → 34 passed. `DATABASE_URL=<muxai_test_astra> REDIS_KEY_PREFIX=astra: pnpm --filter @muxai/api exec vitest run test/billing` → 3 files, 48 passed, 0 failed (default session time zone, after the UTC fix).
- Defect found by TERRA, fixed by ASTRA: timestamps were written 3.5 h off because the pg driver adapter sends UTC text without offset while sessions ran in Asia/Tehran. Fix: `options: '-c TimeZone=UTC'` in `packages/database/src/index.ts`. Regression: the previously failing daily-spend test passes.
- Read line by line: `ledger/ledger.service.ts`, `charging/billing.service.ts`, `payments/payments.service.ts` (approve/reject/audit/announce).
- Findings: design is sound (wallet row lock → idempotent ledger transaction → cached balance in one DB transaction; closing postings share one idempotency key; approval is a conditional UPDATE). Follow-up sent to TERRA: written-off amounts must not count as revenue in reports.

### NOVA Wave 1 review (H0:44)

- `pnpm --filter @muxai/gateway test` → 6 files, 92 passed. `… vitest run test/gateway` → 2 files, 33 passed.
- Read line by line: `domains/gateway/orchestrator.service.ts`, `packages/gateway/src/router.ts` (attempt loop, failover, abort, timeouts).
- Findings: settle/release happens on every path including consumer abandonment (finally block); failover only before first content; usage/finish are emitted after settlement. Not yet run against the real billing and identity modules together — that is the G2 slice run.

### ATLAS Wave 1 phase 1 review (H0:50)

- Re-run by ASTRA on a fresh `muxai_test_astra --push`: `vitest run test/ops` → 2 files, 11 passed.
- Read directly: `common/jobs/pg-boss.job-registry.ts` (queue policy, retry, schedule timer, error logging without payloads), `worker.ts` (graceful stop via stop file), `domains/ops/system-health.controller.ts` (operator-only, no env values), `scripts/lib/common.ps1` stop logic (recorded PID + start time only, never by name or port), compose port bindings (all 127.0.0.1).
- NOT re-run by ASTRA: Playwright smoke (ATLAS claims 8 passed), start/verify/stop.ps1 cycle (ATLAS claims 9 pass / 0 fail / 2 skip on ports 4140/3120). They are re-run at G2 on 4000/3000.
- Untestable here: Docker/compose, CI workflow, PowerShell 7, real Garnet download.
- First migration `20261223003106_init` (ORION) applied to `muxai_dev` by ASTRA with `pnpm db:migrate` after dropping the only existing table `scaffold_probe`.

### LUNA Wave 1 review (H0:57)

- Re-run by ASTRA: `@muxai/ui` typecheck clean, 9 tests passed; `@muxai/web` typecheck clean, 9 tests passed; `eslint apps/web packages/ui --max-warnings=0` clean; `pnpm --filter @muxai/web build` succeeded (19 static pages, fa and en).
- Read directly: `apps/web/src/lib/api/client.ts` (CSRF token in memory only, one retry on CSRF_INVALID, contract validation in development), `packages/ui/src/lib/format.ts` (money string → BigInt, never a JS number; balances truncate). No browser storage use, no mock imports in `src`, DEMO badge driven by `/api/me` and `/api/meta` mode.
- Looked at 3 of 70 screenshots (fa desktop overview, fa mobile billing, en desktop admin payments). Defects sent back: clipped Invoice column on admin payments; action buttons off-screen on mobile tables.
- LIMIT: all Wave 1 screens were exercised against LUNA's mock API only. No screen has been verified against the real API yet; that happens at G2.

### ATLAS phase 2 seed review (H1:04)

- Re-run by ASTRA on a fresh `muxai_test_astra --push`: `vitest run test/ops` → 3 files, 19 passed (includes 8 seed tests: zero-sum ledger, wallet = ledger, reconciliation 0 differences, second run identical, passwords work). `@muxai/api` typecheck clean at that moment.
- Read directly: `seed.ts` (demo mode only, prints no secrets), `domains/ops/seed/run-seed.ts`, `credentials.ts` (random passwords, git-ignored `.local/demo-credentials.txt`), `gateway.adapter.ts` (real GATEWAY_CLIENT calls). No raw SQL or direct Prisma writes in the seed.
- NOT verified by ASTRA: `start.ps1` end to end after the seed step moved (ATLAS did not re-run it either; asked to). Seed not yet run on `muxai_dev`.
- Gaps: no plans/subscriptions/budgets, reseller customer has zero balance, no backdated usage, no embedding requests; gateway adapter matches an error by message text.

### ORION Wave 2 review (H1:10)

- Re-run by ASTRA on a fresh `muxai_test_astra --push`: `vitest run test/scaffold.test.ts test/identity test/isolation` → 10 files, 101 passed. `@muxai/api` typecheck clean.
- Read directly: `invitations/invitation.service.ts` (hashed single-use tokens, one winner under workspace lock, e-mail match for existing accounts), `auth/one-time-links.ts` and `public/dev-mailbox.controller.ts` (mailbox demo-only, 404 in live), `workspaces/member.service.ts` (last-admin rule under row lock, key revocation on removal), password reset in `account/account.service.ts` (no account enumeration, sessions revoked on change), header of `test/isolation/endpoint-matrix.test.ts` (Test B matrix).
- Accepted limitations: no mail channel (links returned to inviter/operator), unverified e-mail addresses, live-mode self-service reset delivers nothing, API keys get 401 (not 404) on session-only routes.
- NOT verified by ASTRA: real browser flows, limiters with Redis down, upgrade path of the second migration.
