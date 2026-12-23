## ORION report — Wave 1: identity core for the vertical slice

Work completed:
- `core.prisma`: users, sessions, workspaces, memberships, invitations, password_reset_tokens, api_keys, audit_log, notifications (`ScaffoldProbe` deleted). SQL constraints in `domains/identity/sql/01-core-constraints.sql`: lower-case emails, one-level reseller, non-negative key cap, revoked consistency, one open invitation per email, append-only audit log (UPDATE/DELETE/TRUNCATE).
- Auth: login, logout, `GET /api/me`, `POST /api/me/active-workspace`; argon2id with equal work for unknown emails; atomic Lua limiter (10 failures per email, 50 per IP, 15 min; fails closed with 503 when Redis is down); SHA-256-hashed sessions with idle + absolute expiry; CSRF token + Origin check.
- Real `PrincipalResolver` (session + API key), read from the database on every request. API keys: list, create (secret once), revoke; `apikey.revoked` event; audit in the same transaction.
- Ports: Directory, Access, Audit, Notification, EventBus, local Storage. `IdentityProvisioningService` exported.
- HTTP hardening in `common/http/configure-app.ts`, shared by `main.ts` and the tests: CORS, helmet, cookie, multipart, request ID, pino redaction, body limits (1 MiB; 20 MiB on /v1, /v1beta, /api/studio; 20 MiB per uploaded file), raw SSE keeps headers and is unbuffered.

Files modified:
- `packages/database/prisma/schema/core.prisma`, `packages/contracts/src/http/identity.ts`
- `apps/api/src/main.ts`, `apps/api/src/common/**` (not `jobs/`), `apps/api/src/domains/identity/**`
- `apps/api/test/scaffold.test.ts`, `apps/api/test/identity/**`, `apps/api/test/isolation/**`

Dependencies added: none.

Tests executed (exact commands):
- `node packages/database/scripts/test-db.mjs orion --push`
- `DATABASE_URL=<muxai_test_orion> REDIS_KEY_PREFIX=orion: pnpm --filter @muxai/api exec vitest run test/scaffold.test.ts test/identity test/isolation`
- `pnpm --filter @muxai/api typecheck`
- `pnpm exec eslint apps/api/src/common apps/api/src/main.ts apps/api/src/domains/identity apps/api/test/identity apps/api/test/isolation apps/api/test/scaffold.test.ts packages/database`
- SWC build into a temporary directory, booted on 127.0.0.1:4101, three curl requests, stopped, directory removed.

Actual results:
- Final run: 6 files, 50 passed, 0 failed. Typecheck and lint: no errors.
- First run had 2 failures, both real defects, fixed in the code: oversized uploads returned 500 instead of 413; the audit trigger's SQLSTATE was reported by Prisma as a foreign-key error.
- Built API: booted, `/health/ready` 200, `/api/me` 401, bad login 401; `?key=` redacted and password absent in the log.

Known limitations:
- No migration yet (as instructed). `muxai_dev` lacks these tables, so the API and `pnpm test` fail against it until the first migration.
- A state-changing request without an Origin header is accepted if its CSRF token is valid (non-browser clients); a wrong Origin is always rejected. Login has no CSRF token, only the Origin check.
- The per-email limit lets a third party lock an email out of sign-in for up to 15 minutes.
- Not tested: login limiter with Redis down; worker entrypoint with the new modules; a real browser.
- Invitations and password reset are tables only (Wave 2).

Decisions to review:
- `workspaceId` is `''` (`NO_WORKSPACE_ID`) for a session without a usable workspace, e.g. an operator without a membership. The guard then allows only `RequireOperator` and the new `WorkspaceOptional` routes; others get 403 `NO_ACTIVE_WORKSPACE`.
- Admin-created keys are workspace service keys (`ownerUserId` null) unless the request names an active member. Keys of a suspended or removed owner stop working.
- `PrincipalResolver` moved from `CommonModule` to the global identity module. Tests that boot `AppModule` and override it work unchanged; a graph without `IdentityDomainModule` must provide it itself.
- `getApiKeySpendingLimit` throws for an unknown key instead of returning null ("no cap").

Integration requirements (what others must change or call):
- ASTRA: tell ORION when to cut the migration. Contract change to review: `ApiKeyDto.ownerUserId` (required, nullable) and `CreateApiKeyRequest.ownerUserId` (optional).
- ATLAS / ASTRA: `JOB_REGISTRY` in `common.module.ts` is still the stub; `common/jobs/pg-boss.job-registry.ts` now exists and asks to be registered there. ORION left it as briefed and can do it on request.
- All: tests that need cookies, CORS or real sessions call `createHttpStack` + `configureApp` before `app.init()`; see `test/identity/helpers.ts`.
- TERRA, SOL: operators reading another workspace's file use `getForWorkspace` behind `RequireOperator`; `get` answers 404 across workspaces.
- TERRA, NOVA: operator-only routes must not use `principal.workspaceId`; it can be `''`.
- ATLAS seed: pass a stable `id` to `ensureWorkspace`; without one each call creates a workspace. `ensureUser` never changes an existing user.
- LUNA: handle `activeWorkspaceId: null` and the error codes listed at the top of `http/identity.ts`; send credentials and `x-muxai-csrf`.
