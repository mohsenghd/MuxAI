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

## ORION report — Wave 2: identity administration, integration point 1

Work completed:
- Invitations (7 days, hashed, single use, one open per email; resend, revoke, preview, accept as new or signed-in user), development mailbox (demo only), members (role, models, suspend, reactivate, remove, last-admin rule under a workspace lock), own account (profile, sessions, password change, reset), workspace settings, API key update and in-place rotation, reseller customers, operator administration, audit views, notifications, access requests. Endpoint list and error codes: header of `packages/contracts/src/http/identity.ts`.
- `init` migration (29 tables). `cut-migration.mjs` now refuses non-additive diffs and has `--dry-run`.
- `main.ts` listens on `env.API_HOST`; `JOB_REGISTRY` is ATLAS's `jobRegistryProvider`; `registerErrorRenderer` in `common/http/error-renderer.registry.ts` (NOVA uses it).
- Test B: `test/isolation/endpoint-matrix.test.ts`; a new identity route with a parameter fails it until listed there.

Files modified:
- `apps/api/src/main.ts`, `apps/api/src/common/{common.module.ts,http/**}`, `apps/api/src/domains/identity/**` (`auth/login-limiter.ts` replaced by `auth/attempt-limiter.ts`), `packages/contracts/src/http/identity.ts`, `packages/database/{prisma/schema/core.prisma,prisma/migrations/**,scripts/cut-migration.mjs}`, `apps/api/test/{identity,isolation}/**`

Dependencies added: none.

Tests executed (exact commands):
- `node packages/database/scripts/test-db.mjs orion --push`
- `DATABASE_URL=<muxai_test_orion> REDIS_KEY_PREFIX=orion: pnpm --filter @muxai/api exec vitest run test/scaffold.test.ts test/identity test/isolation`
- `pnpm --filter @muxai/api typecheck`; `pnpm exec eslint` on the owned paths
- `node packages/database/scripts/cut-migration.mjs wave2 --dry-run`
- SWC build booted as API (127.0.0.1:4101) and as worker, both stopped.

Actual results:
- 10 files, 101 passed, 0 failed; typecheck and lint clean.
- The previous run was 100/101: the renderer probe used a path under `/v1`, which NOVA's renderer now owns. The probe path was moved, the assertions are unchanged.
- Dry run: additive only (13 tables); applies on top of `init`; domain SQL files are idempotent.

Known limitations:
- The second migration is NOT cut (waiting for ASTRA). `muxai_dev` lacks the 13 billing, gateway and studio tables until then.
- Whoever creates an invitation sees its link and could accept it. A reseller could thus become the first admin of an empty customer; the trail shows who invited and that it was accepted. Inherent while no email is sent.
- Live mode: self-service password reset delivers nothing; an operator issues the link.
- Expired sessions, tokens and mailbox rows are never purged.
- Not tested: limiters with Redis down; a real browser.

Decisions to review:
- Suspension or removal detaches the person's sessions from the workspace instead of signing them out: they may be active elsewhere. Access ends at the next request.
- Removal revokes the member's own keys for good; suspension only blocks them.
- Rotation keeps the key record, so a spending cap cannot be reset by rotating.
- API keys get 401, not 404, on `/api/*`: that surface accepts sessions only.
- Workspace audit view shows platform staff and resellers as PLATFORM, and hides metadata of other domains.

Integration requirements (what others must change or call):
- ASTRA: say when to cut migration 2. `AuditPort.record` runs outside the caller's transaction, so TERRA's audit entries survive a rollback; fixing it needs a contract change.
- ATLAS: `worker.ts` uses the default Nest logger, without redaction; use `PinoNestLogger`.
- TERRA, NOVA: triggers raising `restrict_violation` appear in Prisma as foreign-key errors.
- LUNA: build against the header of `http/identity.ts`; never say that an email was sent.

## ORION report — Integration point 2 and Wave 3: deletion, downloads, hardening

Work completed:
- Migration `20261223005410_wave2` (13 tables, 29 columns, 10 enums), proven on a populated `init` database; applied to `muxai_dev` by ASTRA.
- `AuditPort.record(entry, { transaction })` writes inside the caller's transaction.
- Purge job `identity.purge` (hourly, worker): sessions 30 days after their end, reset tokens and invitation token hashes 7 days after closing, mailbox rows after 7 days; repeats deletion events for 7 days. Never touches `audit_log`.
- Data deletion: workspace (admin request, operator confirmation) and account (self-service with password, or operator). Endpoints: header of `http/identity.ts`. New table `data_deletions`, SQL in `domains/identity/sql/02-data-deletion.sql`.
- Download links: `common/downloads/{download-links.service,download.controller,send-file}.ts`, `GET /api/downloads?token=`.
- Hardening: `X-Frame-Options: DENY`, JSON depth limit 64, Redis commands bounded to 1.5 s, one log line per Redis outage.

Files modified:
- `apps/api/src/common/{common.module.ts,downloads/**,http/configure-app.ts,storage/local-storage.ts}`, `apps/api/src/domains/identity/**`, `packages/contracts/src/http/identity.ts`, `packages/database/prisma/{schema/core.prisma,migrations/**}`, `apps/api/test/{identity,isolation}/**`

Dependencies added: none.

Tests executed (exact commands):
- `node packages/database/scripts/test-db.mjs orion --push`
- `DATABASE_URL=<muxai_test_orion> REDIS_KEY_PREFIX=orion: pnpm --filter @muxai/api exec vitest run test/scaffold.test.ts test/identity test/isolation`
- `pnpm --filter @muxai/api typecheck`; `pnpm exec eslint` on the owned paths
- `node packages/database/scripts/cut-migration.mjs wave3 --dry-run`

Actual results:
- 14 files, 122 passed, 0 failed, twice in a row. Lint clean. Typecheck: no errors in ORION's files; 4 in gateway and studio files being edited.
- Defects found by the new tests and fixed: signing in with the placeholder address of a deleted account returned 500; with Redis down the limiters refused only after several seconds; a successful account deletion used up the per-IP allowance.
- Wave 3 dry run: additive only, applies on top of `wave2`. Not cut.

Known limitations:
- No mail channel: invitation and reset links are returned to the person who creates them, email addresses are not verified, and in live mode only an operator can issue a reset link. Texts say "link created", never "sent".
- Until migration 3, `muxai_dev` lacks `data_deletions`: the deletion endpoints, operator suspend/reactivate, admin invitations by operator or reseller to an existing workspace, and the purge job's repeat step fail there. Sign-in and all other reads work.
- The audit log is append-only, so entries written before a deletion keep the emails and IP addresses they contain (invitations, removed members).
- A deleted workspace keeps its name, API key names and payment proofs, as financial records. Remaining credit is not refunded or checked.
- Downloads do not support range requests, so a video cannot be scrubbed before it is loaded.
- Not tested: a real browser.

Decisions to review:
- Deletion state lives in its own table, not in columns on users/workspaces, so the shared client keeps working on databases without migration 3.
- A deleted workspace is SUSPENDED for good; a deleted user is SUSPENDED with name "Deleted user" and email `deleted-<id>@deleted.invalid`. The old address can be registered again.
- The sole admin of a workspace cannot delete the account; the workspace must get another admin or be deleted first.
- Download links work only for the user they were created for, with a live session; API keys cannot use them.

Integration requirements (what others must change or call):
- SOL, TERRA: `links.create(principal, { ref, fileName, contentType, disposition?, ttlSeconds?, scope? })` from `DownloadLinks` (exported by CommonModule); check first that this person may have the file. Generated files: `sendFile(reply, { body, fileName, contentType })`.
- SOL, NOVA, TERRA: subscribe to `workspace.deleted` and `user.deleted`, idempotently. Stored files in documents, media and exports are removed by ORION; rows are yours. Keep ledger, usage and payment rows.
- LUNA: deletion screens; `Deleted user` arrives as a plain English name.
- ASTRA: call for migration 3.

## ORION report — Migration 3, route authorization net, production checks, deletion and credit

Work completed:
- Migration `20261223011306_wave3` cut (additive only). Upgrade proven on init + wave2 with 1182 rows copied from `muxai_dev` plus hand-made rows; not applied to `muxai_dev` by ORION.
- Route net: `test/isolation/route-authorization.test.ts` enumerates every route of `AppModule`. Public, account and member routes are on reviewed lists; admin, reseller, operator and API-key routes follow their URL space. A new public or member route fails until it is added to a list.
- Production: `assertProductionConfig` runs in the ENV factory of CommonModule, so API and worker both refuse weak or placeholder secrets and http origins that are not loopback. Session cookie is always `Secure` when `NODE_ENV=production`. A framework 5xx no longer shows its message on `/api`.
- Deletion: open requests show `credit {available, reserved}`; confirming with credit left is 409 `CREDIT_REMAINING` unless `acknowledgeCredit: true`. Amounts and acknowledgement go into the audit entry.

Files modified: `apps/api/src/common/{common.module.ts,http/app-exception.filter.ts,security/production-config.ts}`, `apps/api/src/domains/identity/{auth/session-cookies.ts,deletion/*}`, `packages/contracts/src/http/identity.ts`, `packages/database/prisma/migrations/20261223011306_wave3/`, `apps/api/test/isolation/{route-map,route-authorization.test}.ts`, `apps/api/test/identity/{helpers,production.test,deletion.test}.ts`

Dependencies added: none

Tests executed (exact commands):
- `node packages/database/scripts/cut-migration.mjs wave3 --dry-run`, then without `--dry-run`; `prisma migrate deploy`; `prisma migrate diff --from-config-datasource --to-schema prisma/schema --exit-code`
- `node packages/database/scripts/test-db.mjs orion` (migrations, not push)
- `DATABASE_URL=<muxai_test_orion> REDIS_KEY_PREFIX=orion: pnpm --filter @muxai/api exec vitest run test/identity test/isolation test/scaffold.test.ts`
- `pnpm exec eslint` on the owned paths; `pnpm --filter @muxai/api typecheck`

Actual results:
- 16 files, 151 passed, 0 failed. Lint clean. Typecheck: 3 errors, all in studio files being edited (`documents.service.ts`, `knowledge.service.ts`).
- No route of any domain failed the authorization checks.

Known limitations:
- The credit check and the deletion are not atomic with billing: credit added between them is not caught, but stays on record in the closed wallet.
- The boot check recognizes placeholders and low-entropy values; it cannot prove that a secret is random.
- Safari may drop a `Secure` cookie on http://localhost (production build, e.g. compose). Not tested in a browser.

Integration requirements (what others must change or call):
- Everybody: a new public or member route must be added to the list in `route-authorization.test.ts` (ORION).
- LUNA: deletion confirmation shows `credit` and sends `acknowledgeCredit: true` only from an explicit checkbox.
- ATLAS: compose needs a random `POSTGRES_PASSWORD`; `CHANGE_ME` is refused in production.

## ORION report — Activity figures, public limits, atomic deletion, headers, Studio and billing isolation

Work completed:
- `GET /api/admin/activity` (operator): distinct active users and workspaces in a range. New table `activity_slots` (half-hour slot, subject kind, ID), written off the request path, kept two years. Waits for migration 4.
- Limits of all public POST routes tested. Fixed: an IPv6 client could use a new address of its /64 for every attempt; the per-IP limits now count the /64.
- Workspace deletion calls `BillingPort.closeWallet` in its transaction. 409 `CREDIT_REMAINING` or `CREDIT_CHANGED` (`expectedCredit`) rolls the closing back. `workspace.deleted` is published before the files are removed.
- Tests: exact header set, foreign origins, Studio and billing report isolation on real rows. Route net updated for the reviewed Studio and billing routes.

Files modified: `packages/database/prisma/schema/core.prisma`, `packages/contracts/src/http/identity.ts`, `apps/api/src/domains/identity/{activity/activity.service,identity.module,admin/admin.controller,auth/attempt-limiter,auth/identity-principal-resolver,deletion/deletion.service,jobs/purge.job}.ts`, `apps/api/test/identity/{activity,public-limits,deletion,hardening}.test.ts`, `apps/api/test/identity/helpers.ts`, `apps/api/test/isolation/{headers,shared-resources,route-authorization}.test.ts`

Dependencies added: none

Tests executed (exact commands):
- `node packages/database/scripts/test-db.mjs orion --push`
- `DATABASE_URL=<muxai_test_orion> REDIS_KEY_PREFIX=orion: pnpm --filter @muxai/api exec vitest run test/scaffold.test.ts test/identity test/isolation` (twice), then `test/billing/closing`
- `pnpm exec eslint` on the owned paths; `pnpm --filter @muxai/api typecheck`; `pnpm --filter @muxai/contracts typecheck`
- `node packages/database/scripts/cut-migration.mjs wave4 --dry-run`

Actual results:
- 196 passed, 1 failed, both runs. The failure is the route net listing `POST /api/studio/media/image-edits`, new and not reviewed. `test/billing/closing`: 10 passed. Lint and typecheck clean.
- Wave 4 dry run: additive only at this moment. Not cut.

Known limitations:
- Activity is unknown before recording starts (`recordedSince`), and a failed write loses at most that process's figure for a minute.
- Public GET routes (`/api/meta`, `/health/*`) have no limit.
- An exact `expectedCredit` can be refused repeatedly while a workspace is in use; suspending it first avoids that.

Integration requirements (what others must change or call):
- ASTRA: review `POST /api/studio/media/image-edits`; call for migration 4.
- LUNA: admin overview reads `/api/admin/activity` and shows `recordedSince`; the deletion dialog sends `expectedCredit` and handles `CREDIT_CHANGED`.

## ORION note — DirectoryPort.isApiKeyActive

Implemented with a test (active, revoked, expired to the millisecond, other workspace, unknown). It checks the key only, not a suspended workspace or owner. Fakes without the method: `test/billing/harness.ts`, `test/gateway/harness.ts` (both `Partial<DirectoryPort>`, so typecheck does not flag them).

## ORION note — API key in the URL, amounts typed by a person

- `?key=` authenticates on `/v1beta/...` only (matched route, not raw URL); everywhere else only headers. Its access log line shows `key=[redacted]`, asserted by test.
- `spendingLimit` uses `usdAmountInputSchema`. Above 10,000,000 USD the answer is `VALIDATION_ERROR`; `SPENDING_LIMIT_TOO_LARGE` no longer exists.

## ORION report — Migration 4 (wave4)

- `packages/database/prisma/migrations/20261223015217_wave4/migration.sql` cut, additive only: enum `ActivitySubject`, table `activity_slots`, column `studio_assistants.max_cost_nano_usd`, plus the domain SQL files. Not applied to `muxai_dev` by ORION.
- Upgrade proof on init + wave2 + wave3 populated by the demo seed and one assistant row: 707 rows, counts and content unchanged, reconciliation 0 differences before and after, all domain SQL re-applies, no drift (upgraded and fresh).
- `POST /api/studio/media/image-edits` listed as a member route; an image-edit job is covered by the isolation matrix.
- `test/scaffold.test.ts test/identity test/isolation` on a migrations-built database: 20 files, 200 passed, 0 failed.

## ORION report — First operator from the command line

- `apps/api/src/create-operator.ts`: `node dist/create-operator.js --email <address> [--additional]`. Password from standard input only (hidden prompt asked twice, or one line from a pipe). Exit 0 created, 1 refused, 2 could not run.
- `IdentityProvisioningService.createOperator`: under a table lock, refuses an existing email and (without `additional`) a second active operator; account and `operator.created` audit entry (SYSTEM, source `cli`) commit together. `emailSchema` is now exported from `packages/contracts/src/http/identity.ts`.
- `test/identity/create-operator.test.ts` runs the built program, including a live production configuration and an unreachable database.
- `test/scaffold.test.ts test/identity test/isolation` on a migrations-built database: 21 files, 213 passed, 0 failed.
- The hidden prompt is tested with a simulated terminal, not yet by hand in a real console.

## ORION report — Outgoing mail (MAIL_DRIVER=smtp), verified against a local SMTP sink only

- `apps/api/src/domains/identity/mail/**` (port, drivers, SMTP_URL parsing, templates, queue) and `jobs/send-mail.job.ts`. Dependency: nodemailer 10.6.8 (MIT-0); 11.x was hours old and would have needed an exemption from the minimum release age.
- The job holds a random nonce; the token is an HMAC of it under a key derived from API_KEY_PEPPER. Retries 10 s, 1, 5, 15 min (5 attempts), counted in the payload. No schema change: the audit entry that issues a link has a `mailId`, the worker writes `*.mail_sent` / `*.mail_failed` with the same one.
- With smtp `inviteUrl` and `resetUrl` are null; `InvitationDto.mail`, `AdminUserDto.resetMail` and `ResellerCustomerDto.adminMail` show QUEUED, SENT or FAILED. With none the links are returned as before and these fields are null.
- Remote smtp:// requires STARTTLS; loopback uses none; URL parameters are refused. Invitation mails: 5 per hour per workspace and address, 200 per hour per sender.
- `test/scaffold.test.ts test/identity test/isolation` on a migrations-built database: 22 files, 237 passed, 0 failed.

## ORION report — Feature inventory (read-only)

Checked SPEC 7, 8 (API keys), 19 and the operator tools against code and test names; the table went to ASTRA in the report. No code changed, no test run. Gaps named: no re-encryption command for provider credentials, no pepper rotation, profile edits and workspace switches not audited, no direct test for a job envelope with a foreign workspace, mail verified against a local sink only.

## ORION report — Trusted proxies done; operator notifications stopped for a schema decision

- `TRUSTED_PROXY_HOPS` is wired in `configure-app.ts` as a function (`hop < hops`): this Fastify version ignores a numeric `trustProxy`. The attempt limiter also drops a port that a proxy appends. `test/identity/trusted-proxy.test.ts`: 5 tests.
- The session cookie's Secure flag depends on NODE_ENV and WEB_ORIGIN only, not on forwarded headers.
- Provider notifications: nothing coded. `notifications.workspace_id` is NOT NULL and operators (seed and create-operator) have no workspace. Proposal: make it nullable plus a partial unique index on (user_id, dedupe_key) where it is null.
- `test/scaffold.test.ts test/identity test/isolation`: 23 files, 238 passed, 4 failed, all in `isolation/shared-resources.test.ts` (402 NO_ACTIVE_SUBSCRIPTION from the uncommitted plan-tools change in Studio). Tests not adjusted.

## ORION report — Migration 5 and operator notifications

- Migration `20261223033620_platform_notifications`: `notifications.workspace_id` nullable, partial unique index `notifications_platform_dedupe_key`. NOT applied to `muxai_dev` (ASTRA does that). `cut-migration.mjs` has a new option `--nullable=<table>.<column>` that lets exactly that DROP NOT NULL through.
- Upgrade proof on migrations 1-4 with 201 rows: same count and content hash, existing index objects untouched and still effective, no drift.
- `notifications/platform-notifications.ts` subscribes to `provider.low_balance` and `provider.health_changed` and writes one row per active operator and episode; dedupe key `<kind>:<providerId>:<occurredAt>`.
- All four `/api/notifications` routes serve an operator without a workspace; anybody else without one still gets 403 NO_ACTIVE_WORKSPACE. They moved from MEMBER to ACCOUNT in `route-authorization.test.ts`. The scope carries an `OR`, as does a cursor: always combine through `AND`.
- `test/identity/platform-notifications.test.ts`: 6 tests, through the real `watchProviders()`. Two deliberate breaks of the scope each made one isolation test fail.
- `test/scaffold.test.ts test/identity test/isolation` on a migrations-built database: 24 files, 248 passed, 0 failed. Workspace typecheck clean.

## ORION report — Intermittent failure in platform-notifications.test.ts

- Test defect, not a product defect. The file started its own worker app, whose scheduled `gateway.provider-health` job re-announced the provider the first test had left low and wrote a row for every active operator, including the one the failing test had just created. Not other files (they run serially) and not a stale operator flag (read from the database on every request).
- Reproduced by holding the window open across a scheduled run: `toHaveLength(1)` got 2; the extra row was created 2 ms after the job completed. That ASTRA's uncaptured failure was the same assertion is an inference.
- Fix, in the test file only: the watch job is called in a second app without a schedule; a separate test starts a real worker, enqueues the job and closes it; low-balance tests end their episode. No assertion weakened. New test: 20 role changes in an open session, each effective on the next request.
- `vitest run test/scaffold.test.ts test/identity test/isolation test/billing/alerts` on a migrations-built database, six consecutive runs: 26 files, 258 passed, 0 failed each.
- Rule for later tests: a test app with role `worker` runs every scheduled job. Start one only where the test is about the worker.

## ORION report — Transaction defaults in createPrismaClient

- `packages/database/src/index.ts`: `transactionOptions: { maxWait: 10_000, timeout: 15_000 }` (Prisma defaults: 2 s and 5 s). Options of a call still win: billing `inTransaction` 15 s / 20 s and the gateway batch insert's 30 s timeout are unchanged.
- Measured with the pg adapter, pool of one: with Prisma's defaults a 3 s wait failed with P2028 after 2 s, also for `$transaction([...])`; a 5.5 s transaction failed too. With the new values all three succeed.
- No identity transaction relies on failing fast. `createOperator` now waits up to 15 s instead of 5 s for its table lock.
- `test/identity/transaction-defaults.test.ts`: 2 tests. Not proven to be the cause of the demo seed's exit 1: that error was never captured.
- `test/scaffold.test.ts test/identity test/isolation`: 25 files, 252 passed, 0 failed.

## ORION report — Phase 2 Wave 1: supply inventory (items 1-6; migration not cut yet)

- `supply-inventory.prisma`, `supply/sql/10-inventory.sql`, `supply/inventory/**`, `supply/jobs/inventory/expiry.job.ts`, the ORION section of `http/supply.ts` (routes, refusal and reason codes in its header).
- Status machines are pure (`agreement-status.ts`, `account-lifecycle.ts`); `allowedActions` and the enforcement use the same functions. `lifecycle.service.ts` is the only writer of `supply_accounts.state`.
- Suspending or terminating clears `current_approval_id`; `AgreementView` takes document, approver and time only from the approval in force. CHECK: APPROVED exactly while an approval exists. Approve names the `version` read.
- Approvals, terms and account events are append-only by trigger; accounts and agreements cannot be deleted.
- `transition()` with a caller's transaction publishes no event: the caller does so after its commit. ARCHIVED is refused through the port.
- Never run `prisma format` in the shared tree: it formats every domain's file. It happened once; whitespace in billing and studio was put back, GatewayAttempt alignment stayed.
- Provider IDs are not checked against the gateway's tables (no port exists).
- `test/supply/inventory`: 5 files, 30 passed; `test/isolation test/scaffold.test.ts`: 7 files, 53 passed; on `muxai_test_orion` built with `--push`. `cut-migration.mjs phase2_supply --dry-run`: additive, applies.
- Next: cut `phase2_supply` when ASTRA says the schemas are stable; then Wave 2 (CSV, bulk, renewals, Test 1).

## ORION report — Phase 2 Wave 1 step A and Wave 2 inventory (migration still not cut)

- Step A: `providerUsage` (accounts not archived; credentials including those of archived accounts), `permittedRoutingStrategies`, metered supply types refused at create and edit.
- New in `supply/inventory/`: `expiry.service.ts` (pure `planExpiry` + job), `renewals.service.ts`, `import.service.ts`, `csv.ts`, `secrets.ts`, `bulk.service.ts`. Tables `supply_expiry_notices`, `supply_inventory_settings`. Unique (agreement, supplier account reference).
- Expiry looks at the end of uninterrupted cover. Only the nearest threshold reached is announced; larger ones are stored as passed. EXPIRING only from ACTIVE/LIMITED. One failing account is logged and does not stop the run. Events go out after commit: a crash in between loses that one event.
- Dry run = the real import path rolled back. A short bare password in a free-text cell cannot be recognised.
- Additional expenses and purchase corrections use TERRA's `POST /expenses` and `/expenses/:id/reverse`; no second route. A correction is two calls, not atomic.
- Never run `prettier --write` on the shared `contracts/src/http/supply.ts`: it re-wrapped lines in VEGA's section (formatting only).
- `test/supply/inventory` 8 files, 54 passed; `test/isolation test/scaffold.test.ts test/identity` 25 files, 252 passed. Workspace typecheck fails only in TERRA's uncommitted billing/economics files.
- Next: cut `phase2_supply` on ASTRA's signal.

## ORION report — Wave 2 follow-ups, contract 0.2.1, hardening H3/H4/H6/H7 (migration still not cut)

- Follow-ups: `currentTerm.currentLandedCost` on account rows (null when economics is unavailable), `supplierName` on plans, provider row `FOR UPDATE` in credential store/link, expiry notices claimed and delivered from the recorded row (`deliveredAt`; the job only), ARCHIVED pairs in `test1-inventory`, `poolMaxConcurrency` and `quotaGroupExists`.
- H6 `auth/sign-in-limiter.ts`: waits per network and per network+account. Remaining cross-network block: over 10 networks in 15 min makes networks the user has not used for 30 days wait. Two Phase 1 assertions require it.
- H7: CSRF token derived from the session ID; legacy values accepted and hashed by the purge job. Audits `user.profile_updated`, `auth.workspace_switched`.
- H4: `node dist/rotate-keys.js credentials [--check] | api-keys` (exit 0 previous key not needed, 1 still needed, 2 could not run). New encrypted columns go into `ENCRYPTED_COLUMNS`. Needs `API_KEY_PEPPER_PREVIOUS` in the env schema (ASTRA).
- H3: `second-factor.service.ts`, `@RequireSecondFactor()`; proof valid 15 min. Payment approval is NOT guarded until TERRA adds the decorator.
- Schema (additive): `SecondFactor`, `RecoveryCode`, `Session.secondFactorAt`, `ApiKey.pepperId`, `SupplyExpiryNotice.daysLeft/deliveredAt`.
- On `muxai_test_orion` (`--push`): `test/supply/inventory` 59 passed; `test/isolation test/scaffold.test.ts` 53; `test/identity` 228; 0 failed. api and web typecheck and eslint on my paths clean.
- `cut-migration.mjs phase2_supply --dry-run` exits 2: it refuses NOVA's `ALTER TYPE gateway_settlement_state ADD VALUE`. Settle this before cutting.

## ORION report — contract 0.2.3/0.2.4, shutdown order, migration prepared (NOT cut)

- Directory: `pools(poolIds?)`, `sourcesFor({ accountIds })`. Accounts carry `providerOrigin`; credential set/link take `expectedOrigin` and answer 409 `PROVIDER_ORIGIN_CHANGED`. The field is optional until every caller sends it. Changing `providerId` locks both provider rows (`provider-origin.ts`).
- `billing.exchange_rate_expiring` event -> kinds `billing.exchange_rate_expiring` / `billing.exchange_rate_expired`, param `expiresAt` (absent when undated), one row per operator, kind and expiry.
- `purge-job.test.ts` failed because `app.close()` hung: Prisma disconnected while event handlers still waited for a connection. The deletions left by `deletion.test.ts` (repeated for 7 days) made many such handlers; not the CSRF hashing. Now jobs stop first, then the bus drains, then Prisma and Redis close. `test/identity/shutdown.test.ts`.
- `cut-migration.mjs`: `--enum-values`, `--constraints`, `--sql-out`. It compares constraints, indexes and triggers of the existing schema before and after, and always applies the SQL to a scratch database before writing.
- Cut, on ASTRA's signal only:
  `node packages/database/scripts/cut-migration.mjs phase2_supply --enum-values=gateway_settlement_state.UNKNOWN,gateway_request_status.INTERRUPTED --constraints=billing_alerts.billing_alerts_values_check`
  then `node .local/p2-upgrade.mjs 1`, the column-wise comparison `.local/orion/rehearse.mjs`, the drift check and `reconcile.js` on the clone.
- Rehearsed on a clone of the Phase 1 baseline: 55 tables, 833 rows identical on their Phase 1 columns; 162 legs, sum 55226631240; 5 wallets; reconciliation 0; no drift. The baseline has no `billing_alerts` rows; six inserted ones (70/90/100) pass the new CHECK.
- `muxai_test_orion` (`--push`): inventory 63, isolation + scaffold 53, identity 231 passed, 0 failed.
- Two runs of `test/identity` cannot overlap: they use fixed ports 4100-4105.

## ORION report — transaction reads, margin notifications, second factor on purchases

- `accounts.service.ts`: `findIn(tx)` reads account, agreement and terms one after the other; an `include` with several relations runs parallel queries on the single connection of a transaction. Measured with a wrapper around `pg` `Client.query` over the inventory, identity and isolation suites: 592 overlapping calls in inventory before, 0 after.
- `supply.margin_breach` event -> kinds `supply.margin_breach` / `supply.margin_warning` (accountName, modelId), once per operator, kind, account, model and cost rate.
- `@RequireSecondFactor()` on `POST accounts/:id/terms` and `/renewals`. NOT on `POST accounts/import`, which also records purchases (reported to ASTRA).
- The migration is still not cut.
- Second cause of the same warning: Prisma batches `findUnique` calls of one tick; when their argument values differ (for example a time inside `include`) the batch runs in a transaction with parallel relation queries. `AccountsService.find` and `SupplyDirectoryService.capacityScopes` use `findFirst`. Never put a varying value into the `include` of a `findUnique`.

## ORION report — second factor on the CSV import, overlap guard in the inventory tests

- `POST accounts/import` needs a proof unless the body says `dryRun: true`. No other inventory route creates a term or records an expense; no bulk action does.
- `test/supply/inventory/harness.ts` listens for the `pg` warning and fails the file. It catches three or more overlapping queries, not two, and an intermittent batch only when it happens.
- The import refuses long random IDs such as `provider-<uuid>` as secrets (existing check); real IDs are cuids and pass.
- The migration is still not cut.

## ORION report — migrations cut, D2, D3, D5-D8, shared secret rule

- Migrations: `20261223111423_phase2_supply`, `20261223113825_phase2_supply_credential_identity`. `migrate deploy` = `--push` + raw SQL (catalog comparison, `prisma migrate diff --exit-code`). Not applied to `muxai_dev`.
- D2 `inventory/limits-in-force.service.ts`: an account (or a group) does not leave a quota group while a hold, exhaustion, usage in a current window or a running request applies.
- D6-D8 `inventory/identity.service.ts`: one supplier-side account = one MuxAI account. Keyed fingerprints of every key an account ever had (`supply_account_identities`, append-only) and former references; HMAC key in `supply_identity_keys`, sealed by the vault, re-encrypted by `rotate-keys credentials`. All comparisons under one advisory lock; keys without a fingerprint are recorded inside the same transaction first, and by `supply.inventory.identity` (worker start, hourly).
- **Several subscriptions behind one supplier key are ONE account with several terms and quota definitions.** Credentials are no longer shared (for ATLAS's docs).
- `takeOver: { reason }` on set and link: only for the key of an archived account with no hold, exhaustion or current usage; audited `supply.credential.taken_over`.
- Database restored without its encryption key: error in the log at start, 503 `supply_identity_unavailable` when a key is set. Restore the old key into `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS`. If it is lost for good (rehearsed on a private database): 1. `DELETE FROM supply_identity_keys`; the next credential set, or the worker job, makes a new key; 2. enter every live credential again on its own account, held accounts first: until a key is entered again under the new HMAC key, another account can take it. `reconcile inventory` lists every live account still unreadable. The append-only table keeps its old rows and goes on working. Lost: recognition of every key not entered again, including removed, replaced and archived ones; references are still recognised. Until all are entered, set no key on another account. Treat as a security event.
- `IdentityService.check()` is the inventory reconciliation; `reconcile.ts` (ATLAS) does not call it yet.
- D3 `common/security/secret-text.ts`, `common/http/operator-text.pipe.ts`; lists of refused and accepted text in `test/identity/secret-text.test.ts`. Fields named `...Id`, `...Ids`, `...Key` may be random. A bare 64-hex transaction hash in free text is refused.
- D5: `POST api-keys` and `api-keys/:id/rotate` need a recent proof from a user with a second factor.
- Margin notifications dedupe per event (`occurredAt`), not per cost rate.
- Results after the last change: inventory 76, identity 292, routing + isolation 186, economics 66, billing/admin + ops 74 passed; capacity 169 before the last pipe change. Open in VEGA's suites, not from this work as far as checked: D9, evasion "limit is used up", crash, write-ahead, stale-selection.

## ORION report — unreadable credentials in the reconciliation, refusal codes as a list

- `IdentityService.check()` lists each live account whose stored credential cannot be opened (`account <id>`, unreadable). It still throws when the identity key cannot be opened.
- `INVENTORY_REFUSAL_CODES`, `SUPPLY_IDENTITY_ERROR_CODES` in `packages/contracts/src/http/supply.ts`. `replaceShared` removed. `CREDENTIAL_NOT_SHAREABLE` stays: linking a credential of another agreement or connection.
- Import and bulk rows carry `accountId` when a refusal names an account.

## ORION report — second factor on activation, identifiers in operator text

- `POST accounts/:id/transition` with `to: 'ACTIVE'` and `POST accounts/bulk` with `to: 'ACTIVE'` need a recent proof from an operator with a second factor. Every other target does not. No job activates a SUSPENDED, DISABLED or READY account.
- `operator-text.pipe.ts`: entries of a list named `...Models` are identifiers. `secret-text.ts`: a UUID behind an underscore is an ID.
- `limitsInForce` on the capacity port: after S-G2.

## ORION report — nothing queries past an open transaction

- Inventory: every read, port call and event delivery that ran on the pool while a transaction was open now takes the handle or runs outside it. Workspace references are checked before the transaction (`AccountsService.assertWorkspace`). `providerUsage` takes `{ transaction }`.
- Expiry notices are delivered with no transaction open. Runs of one process are serialized; a second worker or a crash may send twice, the notification dedupe key drops the repeat.
- `limits-in-force` uses the port's `limitsInForce`; several accounts are locked together first with `lockCountersOf`. An edit is refused for exhaustion, usage or running requests only on the quota groups it leaves. An open enforcement hold on the account itself or on any scope above it blocks a group change (no restructuring under enforcement review); the lost-scopes rule applies to limits, exhaustion, usage and running requests only.
- Test hook `apps/api/test/single-connection.ts`: `withSingleConnection(builder)` before `compile()`, or `startTestApp({ singleConnection: true })`; `unservedWrites` lists routes a suite forgot. A query past the transaction fails with P2028 after 15 s.
- The mail queue stays inside the transactions that create a link: it uses pg-boss's own connections, so it cannot starve the Prisma pool, and after the commit a crash could lose the mail.
- `secret-text.ts`: random 32-byte base64 keys with few capitals passed (about 1 in 13,000, which also made `secret-text.test.ts` fail at random). Now about 1 in 700,000 (3 of 2,000,000). The test uses a fixed corpus; new random keys only on request: `SECRET_SWEEP=1000000 pnpm exec vitest run test/identity/secret-text.test.ts` in `apps/api`.
- Results: see the hand-back of this task.

## ORION report — cost of the expiry job, P2-12

- The account selection is unchanged. One run reads all open accounts in one bulk query: 2,400 accounts with 3 terms each, 80 operators, nothing due: 6 queries, about 65 ms. TERRA's 21 s came from the test's clock: it moved every leftover account past its term end, so all of them really were due.
- 100 notices due: 2.0 s and 2,106 queries, of which delivery 1.4 s, 902 queries (9 per notice, one insert with a row per operator).
- Delivery has time limits (`DELIVERY_LIMITS`: 10 s per notice, 30 s per run). What does not fit stays open for the next run. Before, a subscriber that hung blocked the job of that process for ever. Open: oldest first, so three or more notices that always hang would use up every run's 30 s and hold back newer ones.
- `archiveLeftovers` in the inventory harness: suites that move the clock by weeks and run the job (`expiry`, `accounts`, `test1-inventory`) archive every account in the test database first. Use it in any new suite of that kind.
- Results: see the hand-back of this task.

## ORION report — D12, D13: limits survive archiving and overlapping edits

- D12: a parent change counts archived accounts below the group, too (`assertMayChangeParent`). An archived account cannot be edited, an agreement of an account never changes and groups are never deleted, so its groups stay what they were while a limit is used or a hold is open on them. No migration.
- D13: `lockGroupLinks` (agreement row, `FOR NO KEY UPDATE`) before the group links are read for a decision: change of an account's group, change of a parent, creation with a parent.
- Lock order of the inventory: account row, `lockGroupLinks`, identity lock, counters (all at once, sorted), group row. Whoever holds the agreement waits only for the later ones. An edit of group and reference together used to take counters before the identity lock, against the order of setting a key.
- The mail queue stays inside the transaction that creates a link: see `MailQueue.queue`. After the commit a crash would lose the mail; inside, a rollback leaves a job that finds no link and ends. pg-boss has its own pool and never waits for one of ours.
- Results: see the hand-back of this task.

## ORION report — D18, D19, D20 and the notification about rates after a term

- D18: `assertNothingStands` reads the groups of the receiving account after the counters are locked. Every parent change of a group with accounts takes the counters of its groups, so it is over before that read or waits for the end of the take-over. No new lock in the take-over paths.
- D19: an edit with a new group and a former reference locks the counters of both accounts in one call (`regrouping`). One order for the whole inventory, written at `lockGroupLinks`: account row, group links, providers, identity, counters, group row. An edit that moved the connection took identity before providers, against the order of setting a key.
- D20: any open hold on an account in the group or below it (archived ones included), on those groups, above them or on the agreement refuses every change of the parent. A group without any account is free.
- `common/database-conflict.ts`: a deadlock or serialization failure is 409 `CONCURRENT_CHANGE` (inventory work, rows of bulk and import, general filter of `/api`), with a warning in the log. A transaction that runs out of time (P2028) is still a 500.
- `supply.rates_after_term` -> kinds `supply.rates_republished`, `supply.stated_rate_kept`, `supply.no_rate_after_term` (`accountName`), once per operator, account, term and outcome.
- Results: see the hand-back of this task.

## ORION report — D25, D26: a conflict after something was stored

- D26 and the same in the sign-in with a second factor: `AuthService.openSession` runs in the transaction that uses up the proof (`tx`). An invitation, a TOTP step or a recovery code is not spent without a session. `SecondFactorService.signIn` replaces `checkSignIn`.
- D25 and `refresh-quota`: `InventoryWork.runAfter` writes what follows a committed change. It repeats a conflict up to five times and never fails the request; what still cannot be written is an error in the log. Every imported account has its own audit entry in its own transaction.
- `CONCURRENT_CHANGE` no longer says that nothing was changed.
- New code that commits twice in one request: put both in one transaction, or use `runAfter` for the second.
- Results: see the hand-back of this task.

## ORION report — D27: a sign-in and an administrative change at once

- The identity lock order is written once, at the top of `identity/database.ts`: workspaces, users, then what belongs to them. `shareWorkspacesOf` and `lockUser` take the first two; a sign-in takes both before it uses up the code.
- After the wait the sign-in checks the account again: deleted, or another password since -> `INVALID_CREDENTIALS`; second factor turned on since -> `SECOND_FACTOR_REQUIRED`.
- Two more paths were against the order and lost the deletion of the account in the same way: the password reset (link before user) and the workspace switch (session before workspace). `test/identity/lock-order.test.ts` holds both. Accepting an invitation, as a new or an existing user, already followed it.
- Results: see the hand-back of this task.

## ORION report — H3: platform operators must have a second factor; waiting holds

- `OPERATOR_SECOND_FACTOR` is read in one place, `SecondFactorService.isMandatory`. `PrincipalGuard` asks `mustEnrolSecondFactor` before `hasProvenSecondFactor`, only where the rule of `RequireSecondFactor` applies: 403 `SECOND_FACTOR_ENROLMENT_REQUIRED`. Turning the own factor off: 409 `SECOND_FACTOR_MANDATORY`.
- `holds.waiting_for_operator` -> kinds `holds.customer_waiting`, `holds.capacity_waiting` (`count`, `oldestSince`), once per operator, side and UTC day.
- Three existing tests issue a password reset as an operator without a factor in live mode, where the default is now "required": by ASTRA's decision they run with `OPERATOR_SECOND_FACTOR: 'optional'`, every assertion unchanged.
- No test was run when this was handed back (the machine was busy with the soak).

## ORION report — D33, D34: a second person as the way around the second factor

- Guarded since D33, with `RequireSecondFactor`: operator `POST workspaces/:id/admin-invitation`, `workspaces/:id/link-reseller` and `workspaces/:id/reactivate` (suspending stays open); reseller `POST customers/:id/admin-invitation`; workspace admin `POST invitations` and `PATCH members/:userId` with any role but a plain MEMBER, and always `POST invitations/:id/resend` and `POST members/:userId/reactivate`, whose request does not say whether it is about an admin. Inviting or changing to MEMBER, suspending, removing, revoking and unlinking stay open.
- `link-reseller`: the reseller can invite the first admin while the customer has no member, also when it already has credit, and its price list applies to the customer from then on.
- D34: `isProven` is false without a factor when the factor is mandatory for this user, so a reset between the two questions of the guard ends in `SECOND_FACTOR_STEP_UP`.
- A new route that gives admin rights or hands over a workspace needs the decorator. Tests: `test/identity/admin-rights-second-factor.test.ts`. Not run when handed back.

## ORION report — D36: edits that widen access need the second factor

- Guarded: `PATCH api-keys/:id` with any field but `name`; `PATCH pools/:id` with a status other than PAUSED or ARCHIVED, with `authorizedWorkspaceIds` or `dedicatedWorkspaceId`, or with `sharedOverflowAllowed` other than false; `PUT pools/:id/members/:accountId` unless `enabled` is exactly false; bulk `add_to_pool`; `PATCH accounts/:id` with `dedicatedWorkspaceId`, whatever its value; `PUT workspace-profiles/:workspaceId`. Open by ASTRA's decision, as limits: `quotaGroupId` and `maxConcurrency` of an account, `PATCH quota-groups/:id`.
- Tests: `test/supply/inventory/pool-second-factor.test.ts`, `test/identity/api-key-second-factor.test.ts`. Not run when handed back.

## ORION report — Phase 3 Wave 1, first hand-back: credentialInInventory and the DTOs

- `SupplyDirectoryPort.credentialInInventory`: `IdentityService.isKnown` compares every value on its own under the identity lock, past keys and archived accounts included. Inside a provider transaction the order stays provider, then identity.
- DTOs in the ORION section of `http/supply.ts`: `supplierProfileSchema`, connection create/update/models/enabled/read with `policy`, `supplyAccountServiceSchema` (reasons, remediation, draining), the account additions and the agreement additions.
- Temporary, until the migration: the agreement service answers 503 `NOT_AVAILABLE_YET` to `productReference`, `approvedOrigins`, `exclusiveUse`, `overflowCap`; reads give their empty values. The routes `profiles`, `connections/**` and `accounts/:id/service` are not registered yet.
- Planned storage: own table `supply_connections` (key = provider ID: agreement, profile, commercial mode, access method, host labels); address and `enabled` stay on the provider row, `profileId`, `profileVersion`, `region` at the top level of its options.
- Next: items 3 to 7 of the task.

## ORION report — Phase 3 Wave 1, items 3 to 7, migration, D-P3-16 (Opus 5.6, claude-opus-5-6), 2026-12-24

- Migration `20261224003850_phase3_supply_connections` (final, never edit). Proof: `node .local/p2-upgrade.mjs <n>`, `node .local/p2-upgrade-compare.mjs muxai_test_upgrade_<n>` for Phase 1, `node .local/orion/upgrade-p2.mjs <database with seven migrations>` for Phase 2 data. VEGA has added `supply_overflow_corrections` since: that is a second additive migration, on ASTRA's word. Until then test databases need `--push`.
- `supply_connections` (key = provider ID) holds agreement, mode and access method; address, switch and profile reference stay on the provider row. `ConnectionsService` is the only writer of `contracted_supplier` rows. Rules are pure functions in `connection-facts.ts`; services and `allowedActions` use the same ones.
- The address is never typed: regions of the profile, an approved origin of the agreement, or `SYNTHETIC_SUPPLIER_URL` for the fixture. A new approval switches off connections its terms no longer cover.
- Portal login only: refused by the service, by the lifecycle for every caller, and a credential also by a database trigger.
- D-P3-16: `attestation` with `to: READY`, only for a profile without a free check and without a failed check; it ends with the credential. Behind a profile READY and ACTIVE need a passed check or an attestation. Phase 2 providers keep the free hand move.
- Overage gate: `OverageControlService` asks `SupplyCapacityPort.overageControlGaps` for BUNDLE and FIXED; no answer refuses. Asked by transition to ACTIVE, routing on, connection on. Only NO_SUPPLIER_USAGE_REPORT is a warning.
- Bundles (mode BUNDLE): no `autoRenewal`, no `renewals` route, not in the renewal lists, no expiry warning; the notice that it has ended stays. Every term is a PURCHASE. The lists go by the mode the connection has now.
- `refresh-quota` reads the balance too and records it through `SUPPLY_BALANCE_PORT`; a failure there is `lastError`, not a failed request.
- `capacityScopes` runs once per request and is one raw query for account, term and connection: QUERY_BUDGET in `slice.test.ts` is at its limit.
- Second migration `20261224010518_phase3_standby_and_overflow_corrections`: `supply_pool_members_weight` is `weight >= 0` (0 = standby, `standby` in the member DTO) and VEGA's table `supply_overflow_corrections`. Same proofs. `--push` is no longer needed.
- Overage gate: `needsOverageControl` selects the same accounts as VEGA's `underGate` (HARD_STOP profiles are out, HYBRID without an approved cap is in); a test compares them over every combination. An account that needs control and has no entry is refused with `gaps: UNKNOWN`.

## ORION report: several keys of one seller account (Phase 3, Wave 2 item)

- Routing of an account behind a profile with `keysShareAccountQuota` needs `supplierAccountReference`
  (`REFERENCE_MISSING`, pure rule `referenceRefusal` in `account-lifecycle.ts`). While routing is on the
  reference can be changed, not removed. Activation is refused while routing is on without one.
- One live account per supplier and reference stays the rule, without an exception for a common quota
  group (the reason is at `IdentityService.assertSole`).
- No comparison with the seller: no real profile has an identity call and no parser or port returns an
  account identifier. No schema change; accounts without a profile are unchanged.
- `test/supply/inventory`: 126 passed. NOVA's `contracted.test.ts` and VEGA's `activation.test.ts` need
  a reference on their accounts.

## ORION report: the last synchronization of an account (Phase 3, Wave 2 follow-up)

- `lastQuotaSyncAt` and `lastSyncAt` of `SupplyAccountDto` include the newest `lastSyncAt` of the
  account's limits from `SupplyCapacityPort.availability`, so reports read by the job count. Shared
  limits count for every member. The column alone knows only an operator's refresh.
- `connection-check.ts`: the fallback to `validate` is gone, `checkConnection` is called directly.
- `test/supply/inventory` 127 passed, `test/supply/routing/slice.test.ts` 22 passed.
- The port view does not say whether a figure was reported or confirmed by hand.

## ORION report: one seller account, VEGA's four defects (Phase 3, Wave 2)

- `inventory/reference.ts`: normalized comparison (NFKC, invisible/Cf/Cc removed, spaces collapsed, case
  folded); the text is stored as entered. Used by claim, routing check, reconciliation and import.
- A reference is one account at the MuxAI supplier AND at the profile's seller. Former references stay
  with a live account. After archive: free under another agreement while nothing stands (used bundle
  always stands); inside the same agreement never.
- `ConnectionLookup.of` also finds `contracted_supplier` rows without a record (`unrecorded`):
  `CONNECTION_NOT_RECORDED` everywhere, and `overageFacts` answers facts that pass no gate.
- No migration: the advisory lock serializes every claim. Two assertions of existing tests followed the
  new decision (`identity.test.ts`, `single-connection.test.ts`).
- one-seller-account 14, inventory 132, slice 22 passed. SOL's `contracted-supply.test.ts` needs
  recorded connections.

## ORION report: one key on one side, and addresses on an agreement (Phase 3, Wave 2)

- `IdentityService.claimCredential` (set and link): identity lock, then a lock per secret value, own
  checks, then `ProviderCredentialPort.credentialInProviders` in the transaction. `CREDENTIAL_OF_PROVIDER`,
  or 503 without the port. `isKnown` takes the same locks.
- The port is looked up on use (`ModuleRef`): the gateway depends on the inventory.
- `test/identity/helpers.ts` has a stand-in for the port while the gateway does not provide it. Remove
  `standInForProviderCredentials` when NOVA's part is in.
- `approvedOrigins`: `assertPublic` in `agreements.service.ts`, 400 `ADDRESS_NOT_ALLOWED`.

## ORION report: stand-in removed, hosts of plans for people (Phase 3, Wave 2)

- `standInForProviderCredentials` is gone from `test/identity/helpers.ts`; the suites use NOVA's port.
- `approvedOrigins` refuses `isInteractivePlanAddress` hosts (400 `ADDRESS_NOT_ALLOWED`). `api.z.ai` stays
  possible: the API shares the host, and an origin has no path.
- 503 `PROVIDER_CREDENTIALS_UNREADABLE` passes through the credential PUT unchanged; nothing is stored.

## ORION report: the deadlocks on `suppliers` (Phase 3, Wave 2)

- They are made on purpose: `test/supply/inventory/database-conflict.test.ts` (since Phase 2) collides two
  transactions on two supplier rows to prove that a deadlock answers 409. 4 per run, half in raw SQL and
  half through the ORM. No claim locks a supplier row.
- Lock order of a claim: account row, group links, provider rows, the ONE identity lock of the
  installation, secret locks (sorted), counters (one call), group row.
- Tests of simultaneous claims now assert the refusal code; new ones cross references between suppliers,
  imports in opposite order, and different secrets on both sides.
- Proof: three fresh databases, 143 inventory and 14 one-seller-account tests passed each time; 12 real
  deadlocks in the log, all from the deliberate test. `identity.test.ts` also passes again on a used
  database (one test had a constant key).

## ORION report: activation and the Service tab ask the overage gate for every profiled account (Phase 3)

- `gapsIn` (`overage-control.service.ts`) is the one place that reads the engine's answer: a missing entry is
  UNKNOWN under the bundle-only gate (`needsOverageControl` = `underGate`, unchanged), and "no gap" elsewhere
  (HYBRID with a cap, HARD_STOP, METERED). No answer at all is UNKNOWN for every account with a profile.
- `assertControlled` (activation, routing on, connection enable) and the Service tab use it for every
  account with a profile. The connection's policy lists such an account only when something is wrong.
- The Service tab also shows OVERAGE_CONTROL (UNKNOWN) when only the availability view refuses with
  `overage_uncontrolled`: an account without a profile whose limit is marked overflowMetered.
- Open: that account can still be activated, because the port has no entry for it. An account without a
  rate card has no gap either (NO_PLANNING_RATE says so). A dimension without a price is known per request only.
- Tests: `connections.test.ts` (30); the other ten files that activate or read a connection pass.
