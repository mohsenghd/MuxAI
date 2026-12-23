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
