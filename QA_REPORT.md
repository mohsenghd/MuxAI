# QA_REPORT

Owned by ASTRA. Only record what was actually executed. Quote real command output for failures.

**Phase 2 (Supply Orchestrator and commercial hardening, 2026-12-23/24):** the evidence is in
[`docs/SUPPLY_QA_REPORT.md`](docs/SUPPLY_QA_REPORT.md) — regression baseline, gates S-G1 to S-G5,
Tests 1–16, release-candidate gates, defect log, changes to existing tests, ASTRA's personal
review — and the status of every hardening item and feature is in
[`docs/COMMERCIAL_READINESS.md`](docs/COMMERCIAL_READINESS.md). Everything below is the Phase 1
report, unchanged: Tests A–L were not weakened, and Phase 2's Test 16 re-ran the Phase 1 suites
(api 729 → 1865 passed on the final code, browser suite 59 passed / 3 skipped / 0 failed on a fresh
database started from a copy of the final commit). Phase 2 was accepted on 2026-12-23 at 23:30Z as a
release candidate for local demonstration, not for commercial use.

Status vocabulary (SPEC §25): Verified locally · Verified with live integration ·
Implemented but unverified · Blocked · Deferred.

## Acceptance tests (SPEC §22)

| Test | Subject | Automated evidence | ASTRA's own check at final acceptance | Result | Date/time (UTC) |
|------|---------|--------------------|---------------------------------------|--------|-----------------|
| A | Startup, persistence, no duplicate credit | Playwright `startup` project; `verify.ps1` 11 passed / 0 failed | Start from nothing (no `.env`, empty database): five migrations, seed, all processes ready. Full stop including PostgreSQL and the Redis-compatible server, then start: row counts of all tables and content hashes of the money tables identical, seed "run 0, already present 55", a session opened before the stop still valid | **Pass** | 2026-12-23 04:26, 04:58–05:00 |
| B | Workspace isolation | `test/isolation` (endpoint matrix, route authorization net, shared resources, headers) inside the api suite | Cross-workspace and cross-member reads 404 / 403 (`.local/adversarial.mjs`, `.local/g3-manual.mjs`); member cannot read the wallet; workspace admin and reseller refused on operator endpoints | **Pass** | 04:30 |
| C | Wallet funding 3,000,000 TOMAN → 10.00 USD, double approval | `test/billing/payments` | 8 parallel approvals → credited 10,000,000,000 nano-USD once, one PAYMENT transaction; also through the browser in Playwright `top-up` ×4 | **Pass** | 04:29 |
| D | Settlement, reservation back to 0 | `packages/billing`, `test/billing/settlement` (exact SPEC vector 10.00 / 3.00 / 1.25 → 8.75) | Real request: RESERVE, SETTLE, charged = wallet decrease, reserved 0 | **Pass** | 04:29 |
| E | Concurrent spending | `test/billing` concurrency (exact SPEC vector 1.00 vs 2 × 0.80) | 50 × 8 parallel requests on a nearly empty wallet: 1 accepted, 399 × 402, never negative, reserved 0 | **Pass** | 04:29 |
| F | Subscriptions | `test/billing/subscriptions`, `test/studio` | Studio chat as a seated member: allowance consumed = charged, wallet unchanged; member without a seat 402; plan tools enforced (locked tabs in the browser) | **Pass** | 04:30, 04:45 |
| G | Reseller 100 / 30 / 4 → 70 / 26 / 96 | `test/billing/reseller` (exact vector) | Idempotent transfer, over-balance 409, foreign 404, upward 403, customer spend leaves the reseller unchanged, aggregates only; parallel whole-balance transfers conserve money | **Pass** | 04:30 |
| H | Gateway | `packages/gateway` 216, `test/gateway` | Error before content → 502, no charge; error after content → partial charge; failover with two mock upstreams; official OpenAI, Anthropic and Google SDKs; five API examples | **Pass** (demo provider and local mocks only — no real provider) | 04:29–04:31 |
| I | Rate limits | `test/limits` | 5 per minute, 12 parallel over two keys → 5 × 200, 7 × 429 with `retry-after`; key spending limit refused at the 31st request | **Pass** | 04:30–04:31 |
| J | Pricing 0.30 @ 40 % → 0.50, history immutable | `packages/billing` pricing, `test/billing/pricing` | New price version charges new requests; the old usage record keeps its version and amount; price below the minimum margin refused (live-mode check 03:25) | **Pass** | 04:29 |
| K | Browser experience fa + en, desktop + mobile | Playwright 59 passed, 3 skipped (by design), 0 failed | 228 page loads over four roles, two languages, two widths (+ dark) with automatic checks; Studio controls operated one by one; CSP walk 18 of 18; one defect found and fixed (27) | **Pass** | 04:27–04:48, 05:06 |
| L | Performance 5 / 20 / 50 clients, 30 workspaces | `tests/perf/run.mjs` | 0 errors at every level, every request settled, nothing left reserved, reconciliation 0 differences; throughput flat at ≈ 79 gateway requests/s on one API process | **Pass** (correctness under load; not a capacity figure) | 04:24 |

Every "Pass" above is on this Windows machine with the local demo provider. None involves a real AI
provider, a real mail server, Docker or a reverse proxy.

## Quality gates per module

Final run by ASTRA on HEAD 8e5efc7 (2026-12-23 05:08–05:15Z): `pnpm typecheck` exit 0 (9 packages),
`pnpm lint` exit 0 (`eslint . --max-warnings=0`), `pnpm test` exit 0 on a fresh five-migration
database, `pnpm build` exit 0; then Playwright on a freshly seeded stack built from the same tree.

| Module | Typecheck | Lint | Unit | Integration (real PostgreSQL + Redis-compatible server) | Build | E2E |
|--------|-----------|------|------|-------------------------------|-------|-----|
| packages/contracts | pass | pass | 6 passed | — | source package, no build | — |
| packages/config | pass | pass | covered by api tests (`production-config`, `loadEnv`) | — | source package | — |
| packages/billing | pass | pass | 47 passed (incl. the SPEC money vectors) | — | source package | — |
| packages/gateway | pass | pass | 216 passed (adapters against local mocks and documented payloads) | — | source package | — |
| packages/database | pass | pass | — | `prisma validate` valid; five migrations applied to fresh databases in every run | client generated | — |
| packages/ui | pass | pass | 13 passed | — | source package | via web |
| apps/api | pass | pass | — | 729 passed, 1 skipped (68 files, 1 skipped file: a developer aid); in-process Nest app on real PostgreSQL 18 and Garnet | SWC, 208 files | via web |
| worker (`apps/api/src/worker.ts`) | pass (same package) | pass | — | job handlers run in api tests with role `worker` | same build | ready in every `start.ps1`; purge, sweep, health and mail jobs exercised |
| apps/web | pass | pass | 43 passed | 18-step CSP walk against the real API | `next build` | Playwright 59 passed, 3 skipped by design, 0 failed |
| tests/e2e, tests/perf, scripts | pass | pass | — | — | — | `start.ps1`, `stop.ps1`, `verify.ps1` (11 / 0 / 0) on PowerShell 5.1 |

Not run anywhere: `compose.yaml`, the CI workflow, PowerShell 7, the BullMQ job driver.

## Critical code paths reviewed directly by ASTRA

Files were read by ASTRA in the main session; "see" points at the gate-evidence entry with the details.

| Path | Files read | Findings | Fixed in | Re-verified |
|------|-----------|----------|----------|-------------|
| Authentication and sessions | `common/auth/principal.guard.ts`, `identity/auth/{identity-principal-resolver,session.service,auth.service,login-limiter}.ts`, `api-keys/api-key-verifier.ts`, `common/security/{csrf,crypto,production-config}.ts`, `common/http/configure-app.ts`, `create-operator.ts` and its CLI | No defect needing a fix at first review. Later: the `?key=` API-key query parameter was accepted on every route. Risks kept: e-mail lockout can be triggered by a third party; CSRF secret stored unhashed; no `Secure` cookie flag on http://localhost | `?key=` limited to `/v1beta/` (ORION, b66ce5f); `Secure` cookie in production (ee759a2) | identity + isolation 213 passed (02:17Z) |
| Authorization and workspace isolation | `test/isolation/{endpoint-matrix,route-map,route-authorization}.test.ts`, `invitations/invitation.service.ts`, `workspaces/member.service.ts`, `studio/access.ts`, `studio/{documents,knowledge,assistants,conversations}.service.ts`, `billing/reports/customer-reports.service.ts` (`ownOnly`) | Plain members could read the workspace wallet balance; 18 Studio routes were outside the reviewed route list while being built | Wallet endpoint admin-only, member overview without wallet (TERRA, LUNA); Studio routes listed (ORION) | route net green in the 619-test run; member pass in the browser at G4 |
| Ledger posting, reserve, settle, release | `billing/ledger/{ledger.service,wallet-closing.service}.ts`, `charging/{billing.service,reservations.service}.ts`, reseller transfer | Sound design (wallet row lock → idempotent ledger transaction → cached balance in one transaction). Found: audit entries were written after commit; the hold sweeper could release a hold whose request had been dispatched; workspace deletion ignored remaining credit; timestamps 3.5 h off | Contracts 0.1.3 (atomic audit), 0.1.4 (`claimUndispatched`), 0.1.7 (`closeWallet`); `-c TimeZone=UTC` in `packages/database` | `test/billing` inside the 619-test run; reconciliation 0 differences after G2, G3, failover check, G4 and the examples |
| Payment approval idempotency | `payments/payments.service.ts` (approve, reject, audit, announce) | Approval is one conditional UPDATE; no defect | — | 8 parallel approvals over HTTP credited once (G2); e2e top-up ×4 (G4) |
| Migrations (SQL read line by line) | `20261223003106_init`, `20261223005410_wave2`, `20261223011306_wave3`, `20261223015217_wave4` | No float money column, no destructive data statement; domain SQL (constraints, append-only triggers) repeated verbatim per migration | — | applied to fresh databases in every suite run and to `muxai_dev` after the reset |
| Provider cost and usage normalization | `packages/gateway/src/router.ts`, `gateway/orchestrator.service.ts`, `request-log.service.ts`, `pricing/volume-discounts.service.ts`, `packages/gateway/src/adapters/vertex.ts`, SigV4 vector in `test/cloud-adapters.test.ts` | A failed attempt that reached a provider has an unknown supplier cost and is not booked as zero (kept as designed). Price publication accepted only nine fraction digits | Shared money input schema, contracts 0.1.9 | failover check by hand (01:37Z); gateway 211 passed |
| Routing and failover | `packages/gateway/src/router.ts` (attempt loop, abort, timeouts), `orchestrator.service.ts`, `gateway/batch/batch.service.ts` | Failover only before the first content; settle or release on every path including consumer abandonment; demo and real routes cannot mix | — | by hand with two mock routes (01:37Z); `test/gateway` in the 619-test run |
| Rate limiting | `test/limits` harness, Lua counters (spike at G1) | Test harness refused any Redis prefix but `nova:` | NOVA | 12 parallel requests → 5 × 200, 7 × 429 (G3); `test/gateway test/limits` 114 passed under `astra:` |
| Secret handling and log redaction | `gateway/credential-vault.ts` (AES-256-GCM, provider ID as AAD), destination guard, `ops/seed/credentials.ts`, `common/jobs/pg-boss.job-registry.ts` (no payloads in logs), `system-health.controller.ts`, `compose.yaml` (`${VAR:?}` secrets, 127.0.0.1 ports), create-operator CLI (password never echoed or accepted as argument) | Exposure incident: a developer web server listened on all interfaces for a few minutes (command in CLAUDE.md lacked `--hostname`) | CLAUDE.md command fixed; no listener on 0.0.0.0 afterwards (netstat) | API key list shows the prefix only (browser, G4); acceptance screenshots mask invitation links |
| File upload, download, CSV export | `common/downloads/{download-links.service,send-file}.ts`, `studio/attachments.service.ts`, `studio/file-type.ts`, `studio/purge.service.ts` | No defect. Limits: no range requests; CSV links export the full history | — | knowledge upload → index → cited answer, image and video download links in the browser (02:30Z) |

## Defect log

Defects found during the build, by whoever found them. "Regression run" names the check ASTRA ran after the fix.

| # | Found by | Reproduction | Cause | Assigned | Fix reviewed | Regression run |
|---|----------|--------------|-------|----------|--------------|----------------|
| 1 | TERRA | Daily-spend test fails; rows written 3.5 h off | pg driver adapter sends UTC text without offset while the session ran in Asia/Tehran | ASTRA (`packages/database`) | yes | `test/billing` daily-spend test passes; all later runs |
| 2 | ASTRA | `test/gateway` with `REDIS_KEY_PREFIX=astra:` → 5 files fail | Harness hard-coded the `nova:` prefix | NOVA | yes | `test/gateway test/limits` 114 passed under `astra:` |
| 3 | ASTRA (screenshots) | Admin payments: Invoice column clipped; table actions off-screen at 390 px | Fixed-width tables | LUNA | yes | browser pass at G4 (card rows, sticky actions) |
| 4 | ASTRA (code review) | Written-off amounts could be read as revenue in reports | Report summed charged + written-off | TERRA | yes | `test/billing/reports/financial-report.test.ts` (write-offs kept out of revenue) |
| 5 | ASTRA (code review) | Audit entry could be missing after a committed business change | Audit written after commit | all API owners, contract 0.1.3 | yes | suites of each domain; create-operator "keeps no account when the audit entry cannot be written" |
| 6 | ASTRA (code review) | Sweeper could release the hold of a request already sent to a provider | Expiry looked at time only | TERRA + NOVA, contract 0.1.4 | yes | `test/billing` and `test/gateway` in the 619-test run |
| 7 | ORION / ASTRA | Workspace deleted while it still held credit | Deletion did not look at the wallet | ORION + TERRA, contract 0.1.7 | yes | identity + billing suites; `CREDIT_CHANGED`, `CREDIT_REMAINING` cases |
| 8 | ASTRA (failover check) | `POST /api/admin/pricing` refused `"2.00"` | Money input required exactly nine fraction digits | TERRA, contract 0.1.9 | yes | `packages/contracts/test/money.test.ts`; billing suite |
| 9 | SOL | `next dev` on port 3110 reachable from the network for a few minutes | Command in CLAUDE.md had no `--hostname 127.0.0.1` | ASTRA | — | netstat: no project listener on 0.0.0.0 |
| 10 | ATLAS (e2e) | Invitation acceptance failed in 4 of 54 Playwright tests | Dialog refetched the preview of a token that had just been spent | LUNA | yes | Playwright 54 passed (G4) |
| 11 | ASTRA (decision) | A plain member could read the workspace wallet balance | Endpoint open to members | TERRA + LUNA | yes | member pass in the browser (G4); isolation suite |
| 12 | ASTRA (code review) | `?key=` accepted as an API key on every route | Gemini dialect handling applied globally | ORION | yes | identity suite |
| 13 | ASTRA | API could not boot for about a minute at 01:24Z | NOVA mid-edit in the shared tree (provider injected before it was in the module) | NOVA (process: atomic edits) | — | later boots and runs |
| 14 | ASTRA (browser, G4) | Member overview: "Your requests" shows 10 while the member made 17 requests | Tiles count wallet-funded usage only and do not say so | LUNA (label) | yes | e240bd7, screenshot inspected |
| 15 | ASTRA / LUNA | Date inputs show `mm/dd/yyyy` in fa; percent digits and per-million wording in fa | Native date control; copy | LUNA | partly: digits and wording fixed; native date input format remains (caption added) | e240bd7 |
| 16 | ATLAS, confirmed by ASTRA | API reference §3.1 said nothing is charged on a timeout | `assess()` returns a hold; the text was wrong | NOVA | yes | e718b91, reference re-read |
| 17 | ASTRA (review) | A batch item larger than the token limit waited for a window that can never fit it | Limiter reported "retry later" for a request that never fits | NOVA | yes | gateway 214, api gateway+limits 131 |
| 18 | NOVA (self-review) | Router recorded a provider attempt although the caller had aborted before dispatch | Attempt recorded before the abort check | NOVA | yes | gateway 214 |
| 19 | ASTRA (review) | A request whose credit is held for review looked like any other row in the usage list | No hold marker in `UsageRecordDto` or CSV | TERRA (LUNA display queued) | backend yes | test/billing 219 |
| 20 | TERRA (open point), ASTRA | Holds parked by the sweeper had no usage record, so customers could not see why credit stayed reserved | No customer view of RECONCILE holds | TERRA (LUNA display queued) | backend yes | test/billing + test/isolation 271 |
| 21 | ASTRA | `docs/providers.md` listed Azure, Bedrock and Vertex as "Not implemented" after they were implemented | Hand-written matrix went stale | ATLAS (now generated by `scripts/provider-docs.mjs`) | yes | 88650eb |
| 22 | ASTRA (live-mode check) | In live mode the "Add provider" dialog preselected "Local demo provider", which cannot be created there | Kind list was the same in both modes | LUNA | yes (code read; LUNA checked it in a browser with the mode rewritten) | 9ca1070; web 42 passed |
| 23 | ASTRA (review) | With SOL's first plan-tools change, another workspace's Studio resource answered 402 instead of 404, and members without a seat could not list or delete their own data: 4 isolation tests red | Plan check ran before the resource lookup | SOL (rule set by ASTRA: lookup first; own data never needs a seat) | yes | `test/isolation test/studio` 120 passed |
| 24 | ASTRA (screenshots) | Tab strips showed a horizontal scrollbar under the tabs | Active-tab underline drawn with a negative margin inside a scrolling list | LUNA | yes | eb8c3f4; web 43, ui 10 passed |
| 25 | ORION | Operators (seed and `operator:create`) have no workspace, so they could not receive provider warnings | `notifications.workspace_id` was NOT NULL | ORION (migration 5, exception to the schema freeze) | yes (SQL read line by line) | combined run 258 passed ×4; low-balance notification seen in the browser by an operator without a workspace |
| 26 | ASTRA | `platform-notifications.test.ts` failed once in three combined runs ("never shows a platform row to somebody who is not, or no longer, an operator") | Test defect: the file's own worker re-announced a low balance on its schedule and wrote a row for an operator created by a later test | ORION (test file only, no assertion weakened) | yes | combined run 258 passed, four times in a row (ASTRA), six (ORION) |
| 27 | ASTRA (screenshots, final acceptance) | In Persian a negative or signed amount showed "دلار" on the wrong side of the number (operator overview gross profit; 32 of 48 amounts on `/fa/billing`) | `Intl` starts a signed fa-IR number with U+200E, which turned the amount left-to-right | LUNA (`packages/ui/src/lib/format.ts`) | yes | ui 13, web 43 passed; measured in the rebuilt app: 101 signed amounts, 0 wrong (9cd478e) |
| 28 | LUNA (report), not reproduced | Demo seed exited 1 on the first run against a fresh database, twice, while the machine was under load; error not captured | Unknown. 83 runs by ATLAS under seven conditions passed. Suspected, unproven: Prisma's default 2 s wait for a connection | ATLAS (seed output now kept in `.data/logs/seed.log`), ORION (client-wide transaction limits 10 s / 15 s) | yes | see "Final acceptance, part 2" |

## Feature status matrix

Vocabulary (SPEC §25): **Verified locally** = automated tests pass and ASTRA exercised it on the running local stack
(demo provider or local mock); **Verified with live integration** = run against a real external service (none in this
build); **Implemented but unverified** = code and tests against mocks or fixtures exist, but the real thing was never
exercised; **Blocked** = could not be built or run on this machine; **Deferred** = not built.
"Partial" notes say what is missing. Sources: engineers' inventories (agent logs, 2026-12-23 ≈03:25–03:40Z), checked by
ASTRA's own runs recorded under "Gate evidence", last at final acceptance (04:19–05:20Z).

### Platform, authentication and workspaces (SPEC §5, §7)

| Feature | Status | Notes |
|---|---|---|
| Landing page, sign in, request access | Verified locally | Request access stores a request for the operator; it creates no account |
| Email + password sign-in, logout, sessions, session revocation | Verified locally | argon2id; 24 h idle / 14 days absolute |
| Password reset | Verified locally | Without mail the link is issued by an operator (or the demo mailbox in demo mode) |
| Invitations, single-use expiring links (7 days) | Verified locally | Concurrent acceptance creates one membership |
| Outgoing mail (SMTP) for invitations and resets | Implemented but unverified | Verified against a local SMTP sink only; no real mail server, STARTTLS or smtps |
| Workspace switching, member suspension and removal, profile settings | Verified locally | E-mail address cannot be changed |
| Roles: operator, workspace admin, member; reseller capability | Verified locally | One reseller level |
| Model restrictions per workspace, member and key | Verified locally | |
| Workspace isolation (queries, caches, files, downloads, exports) | Verified locally | Endpoint matrix + route net + ASTRA's cross-workspace attempts |
| Workspace isolation in background jobs | Implemented but unverified | Jobs filter by workspace; no test runs a job with a mismatched workspace |
| Create first operator in live mode (`operator:create`) | Verified locally | Hidden password prompt tested with a simulated terminal only |
| Enterprise SSO, hierarchies, self-sign-up | Deferred | Out of scope in the SPEC |

### API keys (SPEC §8)

| Feature | Status | Notes |
|---|---|---|
| Create, name, secret shown once, revoke, rotate, expiry, last used | Verified locally | Rotation has no overlap period |
| Model restriction per key | Verified locally | |
| Spending limit per key | Verified locally | A key limited to 0.005 USD was refused at the 31st request, never above the limit |
| Verifier storage (HMAC-SHA-256 with pepper) | Verified locally | The pepper cannot be rotated without invalidating every key |

### AI gateway and customer API (SPEC §8)

| Feature | Status | Notes |
|---|---|---|
| `GET /v1/models`, `POST /v1/chat/completions` | Verified locally | curl, PowerShell, Python, fetch, OpenAI SDKs (Node, Python) |
| `POST /v1/responses` | Verified locally | Stateless subset |
| `POST /v1/messages` | Verified locally | Anthropic SDKs (JS, Python); no `count_tokens` |
| `POST /v1/embeddings` | Verified locally | |
| Gemini `generateContent` / `streamGenerateContent` | Verified locally | `/v1beta` only; `@google/genai` must be pinned to `v1beta` |
| Streaming, token usage, tool calling, structured output | Verified locally | |
| Multimodal input | Partial — Verified locally for images | Images only (plus text documents on `/v1/messages`); demo provider counts images, does not read them; no audio, video or PDF input |
| Capability discovery | Verified locally | `muxai` object on `/v1/models` |
| Batches: create, status, cancel | Verified locally | MuxAI's own batch format, not OpenAI file batches; no batch discount |
| Standardized errors per dialect, rate-limit headers on refusals | Verified locally | |
| Idempotency for synchronous requests | Deferred | `Idempotency-Key` only on batches; a client retry is a new charged request |
| Examples: PowerShell, cURL, Python, JavaScript, OpenAI SDK | Verified locally | |
| AI coding tools against the API | Implemented but unverified | None was run against this build |

### Provider adapters (SPEC §8) — none was ever run against the real service

| Provider | Status | Notes |
|---|---|---|
| Local demo provider | Verified locally | Not reachable in live mode |
| OpenAI, Anthropic, Google Gemini | Implemented but unverified | Local mock and documented payloads only |
| DeepSeek, xAI, Mistral, Qwen, OpenRouter | Implemented but unverified | OpenAI-compatible presets; DeepSeek and Mistral refuse JSON schema |
| Azure OpenAI | Implemented but unverified | No images or audio |
| AWS Bedrock | Implemented but unverified | Signature checked with the AWS test vector |
| Google Vertex AI | Implemented but unverified | Google models only |
| Custom OpenAI-compatible | Verified locally (demo mode, local mock) / Implemented but unverified (live) | Live mode accepts only public HTTPS addresses |
| Live video generation | Blocked | No provider adapter offers video; demo only |

### Routing (SPEC §9)

| Feature | Status | Notes |
|---|---|---|
| Several suppliers per model, selection by eligibility, cost, capability, health, latency, reliability | Verified locally | Failover checked by hand with two mock upstreams |
| Configurable weights, circuit breakers, health checks, load balancing, timeouts, bounded retries, backoff | Verified locally | |
| Failover before first content; no replay after partial content | Verified locally | |
| Requested model never changed | Verified locally | |
| Minimum gross margin guard in routing | Verified locally | |
| Remaining capacity | Partial — Verified locally | Our own concurrency limit per route, not the supplier's quota |
| Supplier attempt cost tracked apart from customer charge | Verified locally | |

### Provider administration (SPEC §10)

| Feature | Status | Notes |
|---|---|---|
| Connections, encrypted credentials (never returned), model mapping, supplier prices | Verified locally | |
| Credit purchases, procurement fees, estimated vs confirmed balance, capacity, disable routes | Verified locally | Fees on a purchase are recorded only |
| Latency and reliability review, route profitability | Verified locally | Last hour + 7 days of health checks |
| Low-balance and health notifications to operators | Verified locally | Low balance seen in the browser by an operator without a workspace; unhealthy / recovered by automated test; a health change is announced once and can be lost if the process dies then |
| Renewal dates | Verified locally | Stored and shown; no reminder |

### Financial system (SPEC §11)

| Feature | Status | Notes |
|---|---|---|
| Wallets, append-only balanced ledger, reconciliation | Verified locally | |
| Paid, trial and promotional credit, expiry | Verified locally | Trial credit is an operator grant, not automatic |
| Reserve → settle once → release | Verified locally | Tests D, E |
| Adjustments, refunds, reversals | Verified locally | Ledger only; the bank transfer back is manual |
| Failed requests, partial streams, cancellation, timeouts, duplicates, late usage | Verified locally | Worker crash simulated by expired holds |
| Held credit visible to customers and operator review | Verified locally | |
| USD / TOMAN with operator-typed exchange rate | Verified locally | No live rate feed; rate has no expiry |
| IRR | Deferred | Label only |

### Pricing (SPEC §12)

| Feature | Status | Notes |
|---|---|---|
| Public, workspace (negotiated), reseller prices; immutable versions | Verified locally | Test J |
| Minimum gross margin, volume discounts | Verified locally | |
| Units: input, output, cached tokens, images, audio and video seconds, requests | Verified locally | Reasoning tokens are part of output |
| Batch price | Deferred | Batch items are charged at normal prices |

### Subscriptions (SPEC §13)

| Feature | Status | Notes |
|---|---|---|
| Monthly and annual plans, seats, allowance, monthly reset, expiry, cancellation, reassignment | Verified locally | Test F |
| Renewal | Verified locally | By invoice and operator approval; never automatic payment |
| Allowed models, plan rate limits | Verified locally | |
| Plan tools (assistants, knowledge, image, audio, video) | Verified locally | Enforced on the server since the hardening round |
| No spill-over between allowance and API credit | Verified locally | |

### Manual payment and invoicing (SPEC §14)

| Feature | Status | Notes |
|---|---|---|
| Top-up request, bank reference, proof upload, approve / reject | Verified locally | Test C |
| Pro forma invoice (printable), tax line | Verified locally | Not connected to an official tax system |
| Customer confirmation | Verified locally | In-app notification |
| Enterprise contract | Deferred | Negotiated price list only |
| Online payment gateway | Deferred | Out of scope in the SPEC |

### Budgets, limits and alerts (SPEC §15)

| Feature | Status | Notes |
|---|---|---|
| Workspace, member and key budgets; hard caps | Verified locally | A running request can exceed its estimate |
| Rate limits: minute, 5 minutes, hour, day, week, month | Verified locally | Sliding windows (24 h, 7 d, 30 d) |
| Scopes: workspace, member, key, model, plan | Verified locally | |
| Alerts at 70 / 90 / 100 % | Verified locally | Wallet, budgets, seat allowance; thresholds fixed; none before credit expiry |

### Reseller (SPEC §16)

| Feature | Status | Notes |
|---|---|---|
| Create customers, allocate funded credit, balances, aggregated usage, distributable credit | Verified locally | Test G |
| Protections: double spend, circular, foreign, trial resale, negative | Verified locally | |
| Link an existing workspace | Verified locally | Operator only |
| Purchase history | Implemented but unverified | Generic payment list; no reseller-specific test |

### AI Studio (SPEC §17)

| Feature | Status | Notes |
|---|---|---|
| Chat: multi-turn, streaming, model choice, history, temporary, rename, delete, regenerate, stop | Verified locally | Every control operated in a browser at final acceptance |
| Markdown (sanitised), copy | Verified locally | Hostile HTML neither rendered nor executed |
| Syntax highlighting of fenced code blocks | Implemented but unverified | Unit-tested renderer; the demo provider never emits a code block, so it was not seen in a browser |
| File attachment (TXT, MD, PDF) | Verified locally | Scanned PDFs refused (no OCR) |
| Image attachment | Verified locally | Only for models with vision (server refuses others with 415); the demo provider counts the image, it does not read it |
| Playground | Verified locally | Parameters, JSON formats, tool definitions (never executed), API examples in four languages |
| Model comparison | Verified locally | A column failing mid-answer is charged for what it delivered |
| Assistants | Verified locally | Document search with sources seen in a browser; calculator arithmetic by automated test only (the demo model calls it with a fixed argument); limits: steps and cost per answer |
| Knowledge base | Verified locally | Demo vectors are hashing, not semantic; live embedding route never run |
| Image studio | Verified locally | Demo images, labelled |
| Audio studio | Verified locally | Speech plays and downloads; transcription takes WAV only and the demo answer is fixed text, labelled |
| Video studio | Verified locally (demo) / Blocked (live) | No live provider |

### Reports (SPEC §18)

| Feature | Status | Notes |
|---|---|---|
| Customer reports, CSV exports | Verified locally | |
| Operator reports | Verified locally | Failed requests: newest 20 + last-hour rate; provider performance: last hour + 7 days |

### Security and privacy (SPEC §19)

| Feature | Status | Notes |
|---|---|---|
| Hashing, sessions, authorization, validation, CSRF, CORS, attempt limits, redaction, safe uploads | Verified locally | |
| Audit log | Partial — Verified locally | Not profile edits or workspace switches |
| Secret management | Partial — Verified locally | Old credential keys still decrypt; no re-encrypt command |
| Web security headers | Partial — Verified locally | CSP allows inline script and style |
| Data deletion | Verified locally | Purge needs the worker |
| Reverse proxy setting | Implemented but unverified | No real proxy was used |
| Second factor | Deferred | |

### Local development and demo (SPEC §20)

| Feature | Status | Notes |
|---|---|---|
| Windows scripts, migrations, seed, health checks | Verified locally | Start from nothing, restart with data services, verify 11/0/0; PowerShell 5.1 only. One unreproduced report of a first-run seed failure under load (83 clean runs afterwards) |
| Docker Compose | Blocked | No Docker on this machine; never run |
| CI workflow | Blocked | Never run |
| BullMQ driver | Blocked | Garnet has no Redis streams; pg-boss is used |
| Demo provider and demo data | Verified locally | |
| Backup and restore | Verified locally | Cold file copy and restore on the same machine, state identical; no restore on another machine, no logical dump, no point-in-time recovery |
| Performance harness | Verified locally | 5 / 20 / 50 clients, 30 workspaces, 0 errors, ledger clean; demo provider on a laptop, not a capacity statement |

## Provider verification

No live provider request is claimed as verified without a successful authorized live call.
No paid request is made without the owner's permission.

**No request was sent to any real AI provider during this build**, paid or free. No vendor key was
present on the machine. Everything below was run against the local demo provider, a local mock
upstream on 127.0.0.1, or payloads copied from the vendors' public documentation.

| Provider | Adapter | What was run | Live call |
|---|---|---|---|
| Local demo provider | `packages/gateway/src/adapters/demo.ts` | Unit, integration, e2e, official SDKs, by hand; all dialects; streaming, tools, errors, partial streams | not applicable (local) |
| OpenAI | OpenAI adapter | Unit tests against a local mock and documented payloads (chat, responses, embeddings, images, speech, transcription, streaming usage) | none |
| Anthropic | Anthropic adapter | Unit tests against documented payloads (messages, streaming events, tool use, cache tokens) | none |
| Google Gemini | Gemini adapter | Unit tests against documented payloads (generateContent, streaming, function calls, usage metadata) | none |
| DeepSeek, xAI, Mistral, Qwen, OpenRouter | OpenAI-compatible presets | Preset options and capability flags in unit tests; same transport as the custom adapter | none |
| Azure OpenAI | `azure_openai` kind of `openai-compatible.ts` | Unit tests in `packages/gateway/test/presets.test.ts` (request shape, ignored parameters) | none |
| AWS Bedrock | Bedrock adapter (Converse) | Unit tests; request signing checked with the published AWS SigV4 test vector | none |
| Google Vertex AI | Vertex adapter | Unit tests: service-account token exchange against a local mock, Google models only | none |
| Custom OpenAI-compatible | OpenAI-compatible adapter | In demo mode against a local mock upstream: failover before first content, no failover after, health checks, low balance (Test H by hand and in `test/gateway`) | none |

In live mode an operator can enter a credential and press "Check"; that is the first real call the
system would make and it has not been made. Prices of the seeded demo models are invented demo
values. Supplier prices for real models must be entered by the operator from the vendor's price list;
nothing in the repository claims to know them.

## Performance results (Test L)

Run by ASTRA on 2026-12-23 04:24Z; full table under "Final acceptance by ASTRA". Summary: 5, 20 and 50
concurrent clients for 20 s each over 30 workspaces, mixed API-key and session traffic plus two web
pages: 9,413 requests, 0 errors, 4,723 gateway requests all settled exactly once, nothing left reserved,
ledger reconciliation 0 differences after each level. Chat p95: 82 ms (5 clients), 768 ms (20),
1,082 ms (50). Throughput stays at about 157 requests/s (79 gateway requests/s): one API process on a
16-thread laptop that also runs the database, the load generator and the web server. An earlier run by
ATLAS is in `docs/performance.md`. Not measured: several API processes, a real provider's latency,
long runs (hours), large tables (millions of usage rows).

## Screenshots

Stored under `docs/screenshots/`. All were taken from the running application with demo data; links
that would grant access (invitation and reset links) are masked.

| Folder | Taken by | What it shows |
|---|---|---|
| `acceptance/{fa,en}-{1440,390}/` | Playwright, last full run at final acceptance | The acceptance workflows in both languages, desktop and mobile: `signed-in-{operator,funded-admin,funded-member,reseller-admin}`, mobile menus (`menu-*`, 390 only), `invitation-pending`, `invitation-accepted`, `dev-mailbox`, `api-key-created` (secret shown once), `api-key-revoked`, `top-up-created`, `top-up-submitted-invoice`, `payment-waiting-for-operator`, `balance-after-approval`, `reseller-transfer`, `studio-answer` (labelled DEMO), `admin-{providers,models,payments,health}` |
| `final/` (36 files) | ASTRA, page sweep on the freshly seeded final build (05:19Z) | `<role>-<language>-<width>-<theme>-<page>.png`: operator (overview, customers, providers, models and prices, payments, reports, health, settings), workspace admin (overview, billing, API access, people, models, settings), member (Studio, overview, billing), reseller (overview, customers, credit, usage); fa and en, 1440 and 375 px, light and dark |
| `studio/` | SOL | AI Studio tabs (chat, playground, compare, assistants, knowledge, image, audio, video) in fa and en, desktop and mobile |
| `wave1/` | LUNA | Design system, shell and the first customer screens during the build |

Committed: `acceptance/` (85 files), `final/` (36), `studio/` (84), `wave1/` (70). LUNA's later working screenshots
(`wave2/`, `wave2-mock/`, `wave3/`, about 1,300 files) are on this machine only and ignored by git.

ASTRA's own final-acceptance screenshots (228 sweep pages and the Studio operation steps) are in the
git-ignored `.local/k/`; they are evidence for this report, not a deliverable.

## Remaining work and deployment checklist

### Remaining work, most important first

1. **Run every provider adapter against the real service** with a small, authorized budget: one plain
   call, one streamed call, one tool call and one failing call per provider; compare the usage and
   cost recorded by MuxAI with the vendor's invoice line. Until then every vendor adapter is
   "Implemented but unverified".
2. **Run `compose.yaml` and the CI workflow** on a machine with Docker and on the Git host. Neither
   has ever been executed. The BullMQ job driver needs a real Redis (Garnet has no streams).
3. **Put the system behind a real reverse proxy with TLS** and check `TRUSTED_PROXY_HOPS`, the
   `Secure` cookie, the Host header and the CSP there. Tighten the CSP (it allows inline script and
   style because of the framework's inline bootstrap).
4. **Outgoing mail against the real mail server** (STARTTLS, authentication, bounce handling).
5. **Idempotency for synchronous API requests**: today a client that retries after a network error
   is charged twice. Batches already take `Idempotency-Key`.
6. **Second factor for operators and workspace admins**; rotation command for the credential key and
   the API-key pepper; audit of profile edits and workspace switches.
7. **Live video provider**; audio and PDF input for chat; batch discount; IRR; enterprise contracts;
   alerts before credit expires; a live exchange-rate source with an expiry time.
8. **An online payment gateway** (out of scope in the SPEC; manual bank transfer is what exists).
9. **Independent security review and a penetration test** before any customer data is stored.
10. **Monitoring and alerting outside the application** (uptime, disk, database size, queue depth,
    error rate) and a tested off-site backup schedule.

### Deployment checklist (nothing here was done; the build never left this machine)

- [ ] `MUXAI_MODE=live`, `NODE_ENV=production`, an empty database. In production the API refuses to
      start with a weak or placeholder `API_KEY_PEPPER`, `CREDENTIALS_ENCRYPTION_KEY` or database
      password, or a non-HTTPS `WEB_ORIGIN` / `API_PUBLIC_URL`
      (`apps/api/src/common/security/production-config.ts`).
- [ ] Fresh random `API_KEY_PEPPER` and `CREDENTIALS_ENCRYPTION_KEY`, kept in a secret manager, never
      in the repository. Losing `CREDENTIALS_ENCRYPTION_KEY` loses every provider credential;
      changing `API_KEY_PEPPER` invalidates every customer API key and download link.
- [ ] PostgreSQL (the build ran on 18) with point-in-time recovery; `pnpm db:migrate` (five
      migrations) before the first start; a real Redis for rate limits; the API and at least one
      worker (`PROCESS_ROLE=worker`) — without a worker nothing is purged, renewed, swept or mailed.
- [ ] TLS at a reverse proxy; the API port reachable only from that proxy; `TRUSTED_PROXY_HOPS` set
      to the number of proxies; `WEB_ORIGIN` and `API_PUBLIC_URL` set to the public HTTPS origins.
- [ ] First operator: `pnpm operator:create --email <address>` on the server console.
- [ ] `MAIL_DRIVER=smtp` with `SMTP_URL` and `MAIL_FROM`; send a test invitation.
- [ ] For each provider: create the connection, enter the credential, press "Check", map models,
      enter supplier prices from the vendor's current list, publish customer prices (the margin guard
      refuses prices below the minimum), record the credit purchase, set the low-balance threshold.
- [ ] Set the TOMAN exchange rate; decide who approves payments (an operator cannot approve a
      payment they recorded for their own workspace).
- [ ] Backup of the database, the `storage` directory and the keys together, with a restore
      rehearsed on a second machine. `docs/operations.md` describes only the local file copy.
- [ ] Run the reconciliation report after the first day of real traffic and compare the supplier
      cost with the vendors' invoices at the end of the first billing period.
- [ ] Legal: terms of service, privacy notice, data-processing terms of each AI provider, tax invoice
      requirements. None of this is in the repository.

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

### SOL Wave 1, TERRA Wave 2, NOVA Wave 2 reviews (H1:10–H1:15)

- SOL: `vitest run test/studio` on fresh `muxai_test_astra` → 26 passed, 1 skipped (manual fixture server); web `test/studio` 7 passed. Read: conversations.service (workspace + user scoping), attachments.service, file-type (extension allow-list + content sniffing), stream-run, controller. LIMIT at review time: subscription funding verified only against a fake BillingPort.
- TERRA: `vitest run test/billing` → 8 files, 111 passed; `@muxai/billing` 46 passed; full `pnpm typecheck` clean at that moment. Read line by line: charging/reservations.service.ts (lock order, exactly-once close, write-off leg, late settlement); read: reseller transfer. Sent back: audit entries must be atomic with the business transaction (contract 0.1.3 `{ transaction }`), budget counters vs refunds.
- NOVA: `@muxai/gateway` 130 passed; `vitest run test/gateway test/limits` → 86 passed on a database built from migrations. DEFECT found by ASTRA: the harness refused any Redis prefix other than `nova:` (5 files failed under `astra:`); NOVA fixed it (claims 86 passed with another prefix; re-verify at G3). Read: credential-vault.ts (AES-256-GCM, provider ID as AAD), destination guard (private ranges blocked in live mode).

### G2 — vertical slice (2026-12-23 04:30 Asia/Tehran, ≈H1:15) — PASSED

Stack started by ASTRA with `scripts/start.ps1 -SkipInstall` on API :4000 / web :3000 (migrations init + wave2 applied, web built, seed run, api/worker/web ready), stopped with `scripts/stop.ps1` (worker stopped gracefully). Scripts used: `.local/g2-slice.mjs`, `.local/g2-manual.mjs` (git-ignored; they read demo credentials, print no secrets).

Slice (workspace ws_demo_empty, real HTTP):
- Admin login 200; cookie flags HttpOnly, SameSite=Lax, Path=/ (no Secure flag on http://localhost — must be verified for production mode).
- POST without CSRF token → 403 CSRF_INVALID.
- Top-up 3,000,000 TOMAN → invoice MUX-2026-000008, tax 1000 bps = 300,000, total 3,300,000, credit 10.000000000 USD; payee/seller fields carry labelled DEMO values.
- Admin approving own payment → 403. Operator approves twice → 200/200, wallet 0 → 10.000000000 (exactly 10,000,000,000 nano-USD once).
- API key created (secret returned once; absent from the list response).
- Streaming POST /v1/chat/completions (muxai-demo-small): 200 text/event-stream, 10 SSE events ending with [DONE], usage 15/33 tokens; response text states it is a demo response.
- Usage record: charged 0.000029400, funding wallet, surface api; wallet 9.999970600; decrease = charged exactly; reserved 0; ledger RESERVE + SETTLE; reconciliation ok, 0 differences.
- Revoked key → 401 invalid_api_key. Another workspace reading the payment → 404.
- Browser (built-in, real API): fa sign-in → Overview shows 9.99 USD, 30-day cost 0.000029, 1 request, the request row; Billing, API Access, People and Studio pages render real data; Studio shows the honest 'no active seat' state. No console errors except the expected 401 before sign-in.

Manual checks:
- C: one payment approved by 8 parallel requests → all 200, credited exactly 10,000,000,000 nano-USD, one new PAYMENT transaction.
- D: one request on muxai-demo-large: RESERVE available −0.002507500 / reserved +0.002507500; SETTLE reserved −0.002507500, available +0.000875500; charged 0.001632000 = wallet delta; reserved 0.
- J: public price doubled → new record charged 0.003264000 on the new price version; old record keeps its version and 0.001632000; original price republished.
- E: 50 iterations × 8 parallel requests on ws_demo_low (0.038861200): 1 accepted, 399 refused with 402, no negative balance seen, final 0.015683200, reserved 0, reconciliation 0 differences.
- Stream pacing with `[[demo:chunk_delay=250]]`: chunks arrived at 29, 285, 548, … 2389 ms — not buffered by the API.

Not covered at G2: streaming in a browser (Studio needs a seat; checked at G3), typecheck was red at that moment from in-progress Wave 3 edits (billing pricing/budgets), screens beyond the five opened.
Layout defects seen at ~1200 px width (sent to LUNA): API keys table header misaligned with columns and name wrapping; billing transactions table needs horizontal scroll.

### ORION Wave 3 review (≈H1:20)

- Re-run by ASTRA on a fresh `muxai_test_astra --push`: `vitest run test/scaffold.test.ts test/identity test/isolation` → 14 files, 122 passed.
- Read directly: `common/downloads/download-links.service.ts` (HMAC with an HKDF-derived key, bound to user + object, live session required on redeem, 5–15 min), `send-file.ts` (attachment by default, inline only for raster images/audio/video, nosniff, no-store), head of `identity/deletion/deletion.service.ts`.
- Accepted decisions: deletion state in a separate `data_deletions` table; deleted users anonymised, ledger/usage/audit rows kept; sole admin cannot delete their account; API keys cannot use download links.
- Known gaps: workspace deletion does not check or refund remaining credit; audit entries written before a deletion keep the e-mail/IP they contain; no range requests on downloads; not exercised in a browser.

### G3 — P0 complete, Tests A B F G H(core) I (2026-12-23 01:10–01:32Z, ≈H1:25–H1:45)

Stack: `scripts/start.ps1 -SkipInstall` after migration `20261223011306_wave3` was applied to `muxai_dev`
(API :4000, worker, web :3000; demo mode). All checks run by ASTRA.

- `scripts/verify.ps1`: 11 passed, 0 failed, 0 skipped (health, data services, 3 migrations up to date,
  reconciliation 0 differences).
- Playwright `--project=startup` (Test A): 6 passed.
- `.local/g3-manual.mjs` over real HTTP with seeded accounts:
  - F: Studio chat as the seated member of `ws_demo_funded` → 200 SSE (started/delta/usage/finish), charged
    0.000031800, allowance consumed +31,800 nano, wallet unchanged; seatless member → 402 `ALLOWANCE_EXHAUSTED`.
  - G: reseller → customer transfer 1.00 sent twice with one idempotency key → 201/201, moved once
    (−1.000000000 / +1.000000000); above balance 409 `INSUFFICIENT_TRANSFERABLE_CREDIT`; non-customer 404;
    upward 403; customer spend 0.002432000 left the reseller unchanged; reseller sees aggregates only.
  - H: `[[demo:error]]` → 502 `upstream_error`, wallet delta 0, hold released; `[[demo:partial_error]]` → 200
    stream with content then an error event, charged 0.000017600 (partial, estimated usage), reserved 0.
  - I: workspace rule 5 requests / 1 min, 12 parallel requests over two keys → 5 × 200, 7 × 429
    (`rate_limit_exceeded`, `retry-after`), `/api/limits` shows 5/5; revoked key 401.
  - Reconciliation after all of it: 0 differences.
- Browser (built-in, fa, 1211 px): signed in as the seated member, Studio chat answer streamed in visible
  increments with the DEMO label, token and cost line shown, no new console errors.
- Restart: snapshot of all 56 tables (row counts; content hashes of ledger, wallet, reservation, usage,
  payment, invoice, transfer and allowance tables) before `stop.ps1`, while stopped, and 20 s after
  `start.ps1` → identical three times. Limitation: the data services stayed up.
- Suites on a fresh database built from the three migrations (`REDIS_KEY_PREFIX=astra:`):
  `test/scaffold.test.ts test/isolation test/identity test/billing` → 29 files, 309 passed, 1 failed.
  The failure is `route-authorization.test.ts` "exposes only the reviewed routes…": 18 member-level Studio
  routes (assistants, documents, media; SOL Wave 3, in progress) are not on the reviewed list yet.
  `test/ops` → 3 files, 25 passed.
- `pnpm lint`: clean for the whole repository. `pnpm typecheck`: 8 of 9 packages clean; `apps/api` had one
  error in a Wave 3 test being written by NOVA (`test/gateway/real-modules.test.ts(536,51)`).
- Not done at this gate: failover between two live routes by hand; restart of the data services; Tests K and L.

### ORION route net + production check, TERRA Wave 3, ATLAS phase 3 reviews (≈H1:40)

- ORION (commit ee759a2): read `common/security/production-config.ts` (refuses weak pepper/key/DB password
  and non-https public URLs when `NODE_ENV=production`; messages name the variable, never the value) and
  `test/isolation/route-{map,authorization.test}.ts` (enumerates every Nest route, asserts Fastify serves no
  other, fixed reviewed lists for public/account/member, 401/403 matrix per role, CSRF on every
  state-changing session route).
- TERRA (commit 97ff299): read `ledger/wallet-closing.service.ts` (close under the wallet row lock, audit in
  the same transaction, no money moves), `reservations.service.ts` sweeper (asks `GATEWAY_DISPATCH`;
  undispatched → release, others parked `EXPIRED_HOLD`), NOVA's `claimUndispatched` (single atomic UPDATE …
  RETURNING), `pricing/volume-discounts.service.ts` (bigint spend, tiers as decimal strings). Open: the
  minimum-price check at publication has no `RouteCostPort` provider yet (contract 0.1.6 published, NOVA asked).
- ATLAS (commit 96b5f92): `test/ops` 25 passed; acceptance screenshots checked: API key prefix only, invitation
  links masked. Full Playwright run by ASTRA still due.
- Decisions: plain members no longer see the workspace wallet balance (TERRA building); no `WORKSPACE_DELETED`
  billing code (closed wallet answers `WORKSPACE_SUSPENDED` with `details.deleted`).

### Test H failover by hand (2026-12-23 01:37Z, ≈H1:51)

`.local/h-failover-run.mjs` on the running stack (demo mode): a temporary model with two OpenAI-compatible
routes on a local mock upstream (127.0.0.1:4090; route a cheaper and failing, route b healthy), public price
2.000000000 per million for every unit.

- A, upstream 500 before any content: the client got 200 with route b's answer; `gateway_attempts` shows
  sequence 0 error on route a and sequence 1 success on route b; one usage record, charged 40,000 nano
  (20 tokens × 2 USD/M), wallet −0.000040000, reserved 0.
- B, route a sends the first content and then drops the connection: the client received that content
  followed by an error event (`upstream_error`), no second attempt (route b was not called), outcome PARTIAL,
  charged 34,000 nano on estimated usage, reserved 0.
- In both cases `supplier_cost` is null with the known part kept in `known_supplier_cost`: a failed attempt
  that reached the provider has an unknown supplier charge, and it is not booked as zero.
- A demo model refuses a non-demo route and vice versa (409 `DEMO_FIXTURE`), so demo and real routes cannot mix.
- Reconciliation afterwards: 0 differences. Cleanup: routes, providers and the model disabled, key revoked
  (they remain in `muxai_dev` as disabled rows until the database is reset before final acceptance).
- Observation sent to TERRA: `POST /api/admin/pricing` accepts money only with exactly nine fraction digits,
  while the gateway admin endpoints accept one to nine.

### G4 — P1 features (2026-12-23 02:00–02:20Z, ≈H2:15–H2:35) — PASSED

Run by ASTRA while no API engineer was editing.

| Check | Command | Result |
|---|---|---|
| Typecheck | `pnpm typecheck` | 9/9 packages clean |
| Lint | `pnpm lint` | clean (one transient error from a LUNA file mid-edit; clean on immediate rerun) |
| Unit and integration tests | `pnpm test` (API on a fresh database built from the four migrations) | contracts 6, ui 9, billing 47, gateway 211, web 22, api 619 passed + 1 skipped (manual demo server); 0 failed |
| Build | `pnpm build` | API: 198 files compiled by SWC; web: `next build` ok, 57 static pages |
| Clean dataset | `muxai_dev` schema `public` dropped and recreated by ASTRA, then `scripts/start.ps1 -SkipInstall` | four migrations applied, demo seed created (55 demo requests), API :4000, worker and web :3000 ready |
| Stack verification | `scripts/verify.ps1` | 11 passed, 0 failed, 0 skipped; ledger reconciliation 0 differences |
| End to end | `pnpm --filter @muxai/e2e exec playwright test` | 54 passed in 1.6 min (desktop-fa, desktop-en, mobile-fa, mobile-en: sign-in per role, operator screens, API key create/revoke, invitation through the demo mailbox, reseller transfer, Studio chat on the seat allowance, top-up request → approval → credit) |

Browser pass by ASTRA (built-in browser, real API on :4000, seeded accounts):

- Operator, fa and en, 1440 wide: admin overview, payments (pending top-up with TOMAN amount, tax, rate), financial reports, providers (every vendor kind labelled "implemented, unverified"; only the local demo provider is active), models and prices with landed cost per route, customers, system health, platform settings (seller and bank details marked as demo). Numbers in fa use Persian digits.
- Workspace admin (ws_demo_funded), fa, 1440 wide: overview with daily cost chart, billing (wallet 18.96 USD = seed 14.97 + four e2e top-ups of 1 USD − usage), people and invitations, API keys (prefix only, revoked keys marked).
- Member (ws_demo_funded), en and fa, 375 wide: overview shows own spend, own budget and own allowance, no workspace wallet; People shows "Only a workspace admin manages people"; `/admin` shows "This screen is for platform operators only"; Studio opens with the allowance line.
- Reseller admin, fa and en, 1440 wide: reseller overview, credit allocation, transactions (seed transfer 5.00 + four e2e transfers of 0.25), customer usage empty state. Reseller 23.99 and customer 6.00 agree with those transfers.
- Console: only 401 responses from the signed-out session probe on sign-in pages.

Findings:

- Cross-check of the member's meters against `usage_records`: 10 wallet-funded requests = 9,958,000 nano = MEMBER budget consumed; 7 subscription-funded Studio requests = 14,732,000 nano = allowance meter consumed. Both meters exact. The overview tiles "Your spend" and "Your requests" cover wallet-funded requests only and do not say so (defect, minor, open).
- System health lists one failed `identity.purge` job: created 00:59Z, before migration wave3 existed in `muxai_dev`; the `pgboss` schema survived the reset. Stale record; the reset before final acceptance also drops `pgboss`.
- Date inputs render as `mm/dd/yyyy` in fa (known, open with LUNA).

### ORION create-operator review (≈H2:32)

Read: `apps/api/src/create-operator.ts`, `domains/identity/provisioning/create-operator-cli.ts`, the `createOperator` method (table lock, duplicate e-mail and second-operator refusals, audit entry in the same transaction). Run by ASTRA on a fresh `muxai_test_astra`: scaffold + identity + isolation 213 passed, 0 failed (13 new); api and contracts typecheck and eslint clean. By hand with a separately compiled copy: created (exit 0), same e-mail again (exit 1, "it was not changed"), 5-character password (exit 1), `--password` argument (exit 1, value not repeated). Not exercised: the hidden prompt in a real Windows console (simulated terminal only). Root script `pnpm operator:create` added by ASTRA. Commit 714d6a7.

### Wave 4 checks by ASTRA on the integration stack (2026-12-23 02:20–02:31Z, ≈H2:35–H2:45)

API examples (`tests/examples`, key of ws_demo_funded, API :4000): `chat.sh`, `chat.ps1`, `chat.py`, `fetch.mjs`
and `openai-sdk.mjs` (official OpenAI Node SDK) all ran: models, chat, streamed chat, embeddings (256
dimensions), `/v1/messages`, 404 `model_not_found`, 401 `invalid_api_key`.

API surface by hand (curl): `POST /v1/responses` → completed response object; `POST
/v1beta/models/muxai-demo-small:generateContent` and `:streamGenerateContent?alt=sse` with `x-goog-api-key` →
candidates + usageMetadata; `GET /v1/models?key=<key>` → 401 (key in URL only on `/v1beta`); tools → `tool_calls`
with `finish_reason: tool_calls`; `response_format: json_schema` → JSON content; `POST /v1/batches` with three
items (one unknown model) and an Idempotency-Key → `in_progress`, then `completed` with counts 2 completed / 1
failed, results file with two 200 bodies and one 404 body. Reconciliation afterwards: 0 differences.

Studio in the browser as the seated member (en, real API): model comparison of two models (maximum combined
cost shown before the run, per-model tokens and cost after); image generation (0.02 USD, allowance 1.98 → 1.96);
video generation through the worker (0.30 USD, allowance → 1.66); knowledge upload of a Markdown file → Ready,
"Demo index", 1 passage; assistant with the document-search and calculator tools created; chat with the
assistant answered from the uploaded file with a Sources block citing it and a token/cost line. Every output
carried the DEMO label.

Adversarial pass (`.local/adversarial.mjs`, real HTTP):
- Reseller transfer amounts `-1.000000000`, `0`, `0.000000000`, `1e3`, `1,5`, `1.0000000001`, `NaN`,
  `Infinity`, `0x10`, `99999999999`, JSON number `1`, `null`, empty string, Persian digits → all 400
  `VALIDATION_ERROR` naming the amount. `" 1"` (leading space) is trimmed and accepted as 1 USD.
- 20 parallel transfers of 40 % of the distributable credit each → exactly 2 succeeded, 18 × 409
  `INSUFFICIENT_TRANSFERABLE_CREDIT`; reseller decrease = customer increase to the nano; never negative.
- Top-up requests with negative, zero, exponent, unknown currency, negative credit or empty body → 400.
- A member's private document, conversation and assistant: workspace admin 404, member of another workspace
  404 (read, edit, delete), operator through Studio 404.
- Member on `/api/billing/wallet`, `/api/billing/payments` (list and create) → 403; workspace admin on
  `/api/admin/payments` and `/api/admin/billing/reconciliation` → 403.
- Reconciliation afterwards: ok, 0 differences.

Documentation findings: `docs/providers.md` listed Azure OpenAI, Bedrock and Vertex as not implemented
(regenerated by ATLAS with the new `scripts/provider-docs.mjs`, commit 88650eb); the API documentation covered
four endpoints and no compatibility gaps (NOVA is writing `docs/api-reference.md`).

### ORION mail channel and NOVA API reference reviews (2026-12-23 02:40–02:52Z, ≈H2:55–H3:06)

- NOVA, `docs/api-reference.md` (commit f5aeabf): read the authentication, endpoint list, compatibility-gap
  tables and SDK sections; re-ran `pnpm --filter @muxai/gateway exec vitest run` → 213 passed and
  `vitest run test/gateway test/limits` on a fresh `muxai_test_astra` → 11 files, 121 passed; eslint clean.
  Three defects NOVA found in its own dialects while writing were fixed with tests (wrong field names in
  `/v1/responses` errors, nested settings dropped without being reported, misleading refusal text).
  Error found afterwards by ATLAS and confirmed by ASTRA in `billing/charging/assessment.ts`: §3.1 said nothing
  is charged for a failure before the first content, but a timeout or abort after dispatch without usage keeps
  the credit HELD (`PROVIDER_OUTCOME_UNKNOWN`) until an operator resolves it. Code is right, document was
  wrong; correction assigned to NOVA (open).
- ORION, outgoing mail (commit 2b84858, contracts 0.1.10 `Meta.mail`): read `identity/mail/{mail-queue,
  smtp-options,mail-drivers,templates}.ts`, `jobs/send-mail.job.ts`, the reset path in
  `account/account.service.ts`, `common/logging/redact.ts`, `production-config.ts`. Job payload carries a nonce;
  the link token is an HMAC of it under a key derived from `API_KEY_PEPPER`; remote `smtp://` requires STARTTLS
  before login; URL parameters in `SMTP_URL` are refused; names in templates are stripped of control and
  bidi characters and HTML-escaped; delivery state is derived from audit entries (no schema change).
  Re-run by ASTRA on a fresh `muxai_test_astra`: scaffold + identity + isolation → 22 files, 237 passed;
  `pnpm typecheck` 9/9 after the contract addition; `test/scaffold.test.ts test/ops` → 32 passed; eslint clean.
  Dependency: nodemailer 10.6.8 (MIT-0). LIMIT: verified against a local SMTP sink only — no real mail
  server, STARTTLS upgrade or `smtps://` connection has been exercised. With `smtp` there is deliberately no
  hand-over fallback for a reset link. Web states for delivery (LUNA) and documentation (ATLAS) are open.

### NOVA follow-up, ATLAS mail docs, TERRA held-credit reviews (2026-12-23 02:52–03:08Z, ≈H3:06–H3:22)

- NOVA follow-up (e718b91): never-fitting token requests answer 429 with `x-should-retry: false` and no
  `retry-after`; batch items that can never fit fail at once; `/v1/models` carries a `muxai` object
  (capabilities, context, customer prices through `PricingPort.getCustomerPrices`); API reference §3.1
  corrected. Run by ASTRA: `packages/gateway` 214 passed; `test/gateway test/limits` 131 passed;
  typecheck 9/9; eslint clean.
- ATLAS mail docs (e3ff5a1): README, operations and quick start describe `MAIL_DRIVER`; `compose.yaml`
  passes the three variables; `verify.ps1` prints the mail mode; the invitation e2e test skips when
  `meta.mail === 'smtp'`. Read by ASTRA; compose remains untested on this machine.
- TERRA hold marker (d567fdb): `UsageRecordDto.hold`, CSV `held_usd` / `held_reason`. Run by ASTRA:
  `test/billing` 219 passed; `packages/billing` 47 passed; typecheck; eslint clean.
- TERRA held-credit view (2b635be): `GET /api/billing/holds`, reason `interrupted`,
  `UsageRecordDto.reviewed`, CSV `reviewed`. ASTRA read `holds.service.ts` (workspace scope from the
  principal; MEMBER additionally scoped to own `userId`; one RepeatableRead snapshot for rows and
  totals; list capped at 200, totals not capped) and the controller, then added the route to the
  reviewed-route list. Run by ASTRA: `test/billing test/isolation` 23 files / 271 passed;
  `packages/billing` 47 passed; `pnpm typecheck` clean; eslint clean.
- Not yet shown in the UI: hold badge, reviewed badge, held-credit panel (queued for LUNA).

### Official SDKs against the local gateway, LUNA second round (2026-12-23 03:10–03:18Z, ≈H3:24–H3:32)

All calls by ASTRA against the integration stack on 127.0.0.1:4000 with the demo provider and the demo
key of `ws_demo_funded`. Scripts: `.local/sdk-compat/run.mjs`, `run.py` (git-ignored scratch; SDKs
installed into `.local/` only).

| SDK | Version | Calls | Result |
|---|---|---|---|
| `@anthropic-ai/sdk` (JS) | 1.25.0 | create, system + multi-turn, stream, tool use, unknown model, failure inside a stream, bearer token, model list | all as expected; `countTokens` 404 (documented gap) |
| `@google/genai` (JS) | 3.12.0 | generateContent, stream, system instruction + config, function calling, model list, unknown model | all as expected **only with `apiVersion: 'v1beta'`**; without it the SDK calls `/v1` and gets 404, and `models.list()` is silently empty. `embedContent`, `countTokens` 404 (documented gaps) |
| `openai` (Python) | 3.76.1 | chat, stream with usage, tools, responses, responses stream, embeddings, model list, unknown model, bad key, failure inside a stream | all as expected |
| `anthropic` (Python) | 2.25.0 | create, stream, unknown model | all as expected |

The demo provider calls the first offered tool whenever tools are present; `[[demo:tool_call]]` in my
script is not a directive (NOVA's correction). No AI coding tool was run against the build.

LUNA second round (e240bd7), verified by ASTRA: `pnpm typecheck` 9/9; `pnpm lint` clean; web 28 passed;
ui 10 passed; `next build` (separate output folder) ok; dark-mode screenshots of the admin overview,
member overview at 390 px and Studio inspected: readable contrast, no overflow, wallet-only tiles now
say so (defect 14 closed). Defect 15: digits and wording fixed; native date inputs still show the
browser's format, with a caption in the locale's calendar (accepted limitation).

### LIVE mode on an empty private database (2026-12-23 03:22–03:29Z, ≈H3:36–H3:43)

By ASTRA: instance built from HEAD a55834f with `MUXAI_AGENT=live MUXAI_MODE=live` on `muxai_test_live`,
API :4000, web :3000 (`start.ps1`; seed step printed "skipped, demo data is only created with
MUXAI_MODE=demo"). Scripts `.local/live-e2e.mjs`, `.local/live-nocred.mjs`; browser pass in English.

| Check | Result |
|---|---|
| `node apps/api/dist-live/create-operator.js --email …` (password on stdin) | created, exit 0; same e-mail again exit 1 "already exists; it was not changed"; second operator without `--additional` exit 1 |
| Sign-in as that operator in the browser | lands on Payments; no demo badge; workspace screens say "No active workspace" |
| `/api/meta` | `mode: live` |
| Demo-only surfaces | `/api/dev/mailbox` 404; provider kind `demo` refused; `/v1/models` empty; `muxai-demo-small` → 404 `model_not_found` |
| Admin overview on an empty system | zeros, "Activity is recorded since …" note, no invented numbers |
| Provider destinations | `http://127.0.0.1` → "must use HTTPS"; `https://10.0.0.5`, `169.254.169.254`, `localhost` → "points to a private address" |
| Provider without credentials (kind OpenAI, created in the browser; nothing was sent to the vendor) | status "Not configured"; enabling → 409 `PROVIDER_NOT_CONFIGURED` |
| Customer onboarding | operator creates workspace → invitation link returned once (mail is off); accepted once, second accept 400 |
| Manual payment 3,000,000 TOMAN at 300,000 | wallet 10.000000000; the workspace admin approving it → 403 |
| Price below the minimum margin | refused (first attempt), accepted at 2×/2× cost |
| Request to a priced, enabled model with no usable route (plain and streaming) | 503 `no_eligible_route`, wallet unchanged, reserved 0, no demo text |
| Reconciliation | ok, 0 differences |

Not possible here: a request served by a live route. Live mode accepts only public HTTPS upstreams, so
a local mock cannot stand in; the same orchestrator path was exercised in demo mode against a local
OpenAI-compatible mock (Test H failover). Consequence to state in the final report: a self-hosted
OpenAI-compatible server on a private address cannot be connected in live mode.

Defects found: (22) in live mode the "Add provider" dialog preselects "Local demo provider", which
cannot be created there (hint says so) — queued for LUNA.

### Hardening round after the feature inventories (2026-12-23 03:30–03:55Z, ≈H3:44–H4:09)

The four backend owners listed every SPEC feature of their domain against code and tests. The gaps
that were cheap and safe to close were closed; the rest are in the feature status matrix. Every line
below is a run by ASTRA on `muxai_test_astra` (`REDIS_KEY_PREFIX=astra:`) after reading the change.

| Change | Commit | ASTRA's run |
|---|---|---|
| `TRUSTED_PROXY_HOPS` (client address behind a reverse proxy; limiter ignores forwarded ports) — ORION | a863863 | trusted-proxy + auth + public-limits + production tests: 58 passed; eslint clean |
| Plan tools validated against `PLAN_TOOLS` (contracts 0.1.11); allowance alerts at 70 / 90 / 100 % — TERRA | 3d10718 | `test/billing test/gateway test/limits`: 29 files, 378 passed; `packages/billing` 47 passed |
| Demo model with vision; `x-ratelimit-*` and `x-muxai-limit-*` headers on 429; missing tests — NOVA | f1e78ce | same 378-test run; `packages/gateway` 216 passed; `test/ops test/scaffold` 32 passed |
| Provider events carry `providerName` and `occurredAt` (contracts 0.1.12); low balance re-announced per episode — NOVA | 353a110 | `test/gateway/admin.test.ts operations.test.ts`: 24 passed |
| Plan tools enforced on the server in Studio (402 without a seat, 403 `TOOL_NOT_IN_PLAN`) — SOL | 9cf6428 | `test/isolation test/studio`: 120 passed, 1 skipped; Studio web tests 11 passed |
| Image attachment only for models with vision; composer locked without a seat — SOL | 5b046bd | `test/studio`: 72 passed, 1 skipped; eslint, web typecheck clean |
| Web security headers (CSP, frame-ancestors, nosniff, referrer policy), plan tool checkboxes, live-mode provider kinds, operator bell — LUNA | 9ca1070 | `pnpm typecheck` clean, `pnpm lint` clean, web 42 passed, ui 10 passed, `next build` ok |
| Tab strips: no scrollbar on the baseline — LUNA | eb8c3f4 | web 43 passed, ui 10 passed |
| Seed: Team plan lists all tools, a tool-less Starter plan; e2e specs for theme and held credit; docs — ATLAS | 63d1022, 645c6e9 | read; Playwright re-run is part of final acceptance |
| Persian demo image caption with direction isolates — NOVA | 739961c | `packages/gateway` 216 passed |

Defects of this round: 22–26 in the defect log. Not re-run by ASTRA in this round and therefore still
claims of their authors until final acceptance: ATLAS's Playwright run (59 passed, 3 skipped), LUNA's
CSP walk in the browser (18 steps, no violation), SOL's browser checks of image attachment.

### Operator notifications and the intermittent test (2026-12-23 03:55–04:19Z, ≈H4:09–H4:33)

Defect 26: `platform-notifications.test.ts` failed once in ASTRA's three combined runs. ORION reproduced
it by holding the window open: the test file started its own worker app, whose scheduled
`gateway.provider-health` job re-announced a provider that the first test had left low and — correctly —
wrote a row for every active operator, including one created by a later test (`toHaveLength(1)` got 2;
the extra row appeared 2 ms after the scheduled job completed). Not a product defect: a new operator is
meant to be told about an episode that is still going on. Fix in the test file only, no assertion
weakened: the watch job is called in a second app without a schedule; a separate test starts a real
worker; a new test withdraws and returns the operator role 20 times in an open session.

ASTRA after reading the fix: `vitest run test/scaffold.test.ts test/identity test/isolation
test/billing/alerts` on a fresh `muxai_test_astra`, four consecutive runs: 26 files, 258 passed, 0 failed
each (ORION: six). `prisma validate` valid, `pnpm typecheck` clean, eslint clean. Migration 5
(`20261223033620_platform_notifications`) read line by line: one `DROP NOT NULL` on
`notifications.workspace_id`, a partial unique index for platform rows, the domain SQL verbatim.
Committed 20ffff9; docs 004da72 (ATLAS, read by ASTRA).

### Final acceptance by ASTRA (2026-12-23 04:19Z onward, HEAD 004da72 → 9cd478e)

All runs below are ASTRA's own. Scripts under `.local/` are git-ignored helpers.

**Quality gate (04:19–04:23Z).** `pnpm lint` exit 0. `pnpm test` on a fresh five-migration database
(`muxai_test_astra`): contracts 6, ui 10, billing 47, gateway 216, web 43, api 727 passed + 1 skipped
(66 files + 1 skipped file: `studio/demo-server.test.ts`, a developer aid that only runs with
`STUDIO_DEMO_SERVER` set). `pnpm typecheck` clean (run before the commit of migration 5).

**Test L — performance (04:24Z).** Separate stack `MUXAI_AGENT=perf` on `muxai_test_perf`, ports
4145/3125, main stack stopped; `node tests/perf/run.mjs`, 30 workspaces, 20 s per level, demo provider,
one API process, 16 logical CPUs, 4.1 GiB free.

| Clients | Requests | Errors | Throughput | Chat p50 / p95 / p99 (ms) | First token p50 / p95 (ms) | Session API p95 (ms) | Web pages p95 (ms) | Settled / open holds | Reconciliation |
|---|---|---|---|---|---|---|---|---|---|
| 5 | 3033 | 0 | 151/s (gateway 76/s) | 57 / 82 / 100 | 30 / 45 | ≤ 9 | ≤ 7 | 1518 of 1518 / 0 | 0 differences |
| 20 | 3172 | 0 | 157/s (gateway 79/s) | 96 / 768 / 949 | 45 / 442 | ≤ 14 | ≤ 6 | 1591 of 1591 / 0 | 0 differences |
| 50 | 3208 | 0 | 157/s (gateway 79/s) | 401 / 1082 / 1253 | 272 / 645 | ≤ 131 | ≤ 6 | 1614 of 1614 / 0 | 0 differences |

Reading: correct under load (no error, no lost or double settlement, nothing left reserved). Throughput
is flat from 5 to 50 clients at about 79 gateway requests per second: one API process on this laptop is
the limit, and latency grows with the queue. These are demo-provider numbers on a developer machine,
not a capacity statement for production. A first start of that stack failed because a stale
`.local/demo-credentials-perf.txt` from an earlier database was present (the seed refuses to overwrite
keys it cannot find — by design); moved aside, second start clean.

**Test A, part 1 — start from nothing (04:26Z).** `muxai_dev` emptied (schemas `public` and `pgboss`
dropped), `stop.ps1 -Services`, `.env`, `storage/` and the demo credentials file moved aside, then plain
`scripts/start.ps1` with no arguments: prerequisites ok, dependencies up to date, PostgreSQL and the
Redis-compatible server started, `.env` written with 15 generated keys, five migrations applied, API and
web built, demo data seeded (55 demo requests, 0 refused), API, worker and web ready. `verify.ps1`:
11 passed, 0 failed, 0 skipped (incl. migrations up to date and ledger reconciliation 0 differences).

**Playwright (04:27–04:29Z).** `pnpm --filter @muxai/e2e exec playwright test`: 59 passed, 3 skipped,
0 failed in 1.8 min (desktop and mobile, fa and en). The 3 skips are `held-credit.spec.ts` outside
`desktop-en`: the hold it creates stays in the database, so it runs in one project only.

**API examples (04:29Z)** with the seeded key of `ws_demo_funded`: `chat.sh`, `chat.ps1`, `chat.py`,
`fetch.mjs`, `openai-sdk.mjs` all exit 0 with the documented output (models, chat, streamed chat,
embeddings 256 dimensions, `/v1/messages`, 404 `model_not_found`, 401 `invalid_api_key`).

**Tests C, D, E, J (`.local/g2-manual.mjs`, 04:29Z).** C: 3,000,000 TOMAN approved by 8 parallel
requests → credited 10,000,000,000 nano-USD once, one PAYMENT transaction. D: RESERVE 0.002507500,
SETTLE released 0.000875500; charged 1,632,000 nano = wallet decrease; reserved 0. J: price doubled →
new request charged 0.003264000 under the new version; the old record keeps its version and 0.001632000.
E: wallet 0.038861200, 50 × 8 parallel requests → 1 accepted, 399 × 402, never negative, reserved 0,
reconciliation 0 differences.

**Tests F, G, H, I (`.local/g3-manual.mjs`, 04:30Z).** F: Studio stream as a seated member, allowance
+31,800 nano = charged, wallet unchanged; the member reading the workspace wallet → 403; a member without
a seat → 402 `ALLOWANCE_EXHAUSTED`. G: transfer 1.00 sent twice with one idempotency key moved once;
above balance 409; not its customer 404; customer upward 403; customer spend leaves the reseller
unchanged; reseller sees aggregates only; reseller on the operator wallet endpoint 403. H: error before
content → 502, wallet delta 0, RELEASE; error after content → partial, charged 17,600 nano on estimated
usage, reserved 0. I: 5 requests/minute, 12 parallel over two keys → 5 × 200, 7 × 429 with `retry-after`;
`/api/limits` 5/5; revoked key 401. Reconciliation 0 differences. (The script first failed where it read
the wallet as a member — that endpoint has been admin-only since defect 11; the script was corrected,
not the product.)

**Test H failover (`.local/h-failover-run.mjs`, 04:30Z).** Two local mock upstreams: failure before
content on route 1 → route 2 answers, one charge (40,000 nano), two recorded attempts; death after the
first content → no failover, partial answer, charged 34,000 nano on estimated usage; reserved 0;
reconciliation 0 differences.

**Hostile input and isolation (`.local/adversarial.mjs`, 04:30Z).** 14 malformed amounts → 400
`VALIDATION_ERROR` (`" 1"` is trimmed and accepted as 1 USD, as before); parallel transfers of the whole
balance: one wins, money conserved, never negative; hostile top-ups 400; member and cross-workspace
reads 403 / 404; workspace admin on operator endpoints 403; reconciliation 0 differences.

**Official SDKs (04:30Z).** `@anthropic-ai/sdk` 1.25.0: 8 of 9 calls ok (`count_tokens` 404, documented).
`@google/genai` 3.12.0 pinned to `v1beta`: 6 of 8 ok (`embedContent`, `countTokens` 404, documented).
`openai` (Python) 3.76.1: 10 of 10. `anthropic` (Python) 2.25.0: 3 of 3.

**API key with a spending limit (`.local/key-limit.mjs`, 04:31Z).** Key with limit 0.005 USD: 30 requests
of 162,800 nano each accepted (0.004884), the 31st and later → 429 `spend_limit_exceeded`; wallet decrease
4,884,000 nano, reserved 0. The limit was never exceeded.

**Web security headers (04:32Z).** LUNA's `apps/web/test/real-api/csp.ts` run by ASTRA against the
integration stack: 18 of 18 steps passed in light and dark, no CSP violation, no console problem
(the operator notification requests that answered 403 before migration 5 are gone).

**Test K — browser (04:33–04:48Z).**
- Sweep (`.local/k/sweep.mjs`, headless Edge): operator, workspace admin, member and reseller admin ×
  every navigation page × fa and en × 1440 and 375 px (× dark for fa): 228 page loads. Automatic checks
  on each: no console error, no failed request, no horizontal overflow, an `h1`, right text direction,
  no raw message key. Result: nothing but the expected 401 of `/api/me` on the sign-in page.
  Screenshots inspected by eye: operator overview (fa, 375, dark), reseller credit (fa, 1440), member
  billing with the held-credit panel (en, 375).
- Defect 27 found by eye: in Persian a negative amount showed the unit on the wrong side of the number
  (`Intl` prefixes a signed fa-IR number with U+200E). LUNA: 33 amounts per screen pair affected (1 on
  the operator overview, 32 of 48 on `/fa/billing`); fixed in `formatUsd` / `formatToman` with an
  isolate. ASTRA: ui 13 passed, web 43 passed, typechecks and eslint clean; commit 9cd478e.
- Studio controls operated as the seated member (`.local/k/studio-ops*.mjs`, en, 1440): send with
  Markdown and hostile HTML (bold and inline code rendered; no `img`, nothing executed); copy answer
  (clipboard holds the text); regenerate; rename; reload and reopen from history; stop a running answer
  ("Stopped early", output marked estimated, charged); image attached with `muxai-demo-large` (818 input
  tokens); on `muxai-demo-small` the control offers only TXT, MD, PDF ("This model cannot read images")
  and a forced upload is refused by the server with 415; temporary chat not kept; delete. Playground:
  temperature, token limit, example tool → "Tool call requested … Not executed"; the cURL, PowerShell,
  Python and JavaScript examples follow the settings and contain no key; copy works. Compare: two
  answers with costs. Knowledge: upload → Ready → download (identical bytes) → delete. Assistant with
  document search: answer with Sources. Image, video: generated, labelled DEMO, downloaded (17,907 and
  278,592 bytes). Speech: `audio` element plays (2.00 s), WAV downloads; transcription of an uploaded
  WAV answers with fixed text labelled as demo.
- Member without a seat: banner "You have no active subscription seat … requests will be refused";
  Assistants, Knowledge, Image, Audio, Video show "needs a subscription seat" with no enabled control.
- Operator notifications: a provider with a confirmed balance under its threshold → the operator (no
  workspace) has `provider.low_balance` within 5 s, the bell shows 1, `/fa/notifications` shows the
  sentence with the provider name; one row after another watch run.
- Not observable with the demo provider and therefore covered by automated tests only: a fenced code
  block with syntax highlighting (the demo answer is one line), and a real calculation by the
  calculator tool (the demo model calls it with a fixed argument; the tool answered "This is not an
  arithmetic expression").

### Final acceptance by ASTRA, part 2 (2026-12-23 04:58–05:20Z)

**Test A, part 2 — restart including the data services (04:58–05:00Z).** A session was opened and
`.local/snapshot.mjs` taken (row count of every table, content hash of the money tables). `stop.ps1
-Services` (PostgreSQL and the Redis-compatible server stopped, nothing listening on 3000, 4000, 54320,
63790), then `start.ps1` (which also rebuilt with 9cd478e): no pending migrations, seed "demo requests
run 0, refused 0, already present 55", all ready. Snapshot identical; the old session still answered 200
on `/api/me` and the wallet; no credit was added twice.

**Backup and restore rehearsal (05:00–05:04Z).** With everything stopped: `.data/postgres` (373 MB),
`.data/postgres.password`, `storage/`, `.env` copied (9 s). Started; one more API request made (snapshot
differs by one request). Stopped with `-Services`; live data moved aside; the copy put back; `start.ps1
-SkipInstall -SkipBuild`. Snapshot identical to the backup point, the later request gone, session valid,
`verify.ps1` 11 passed / 0 failed, reconciliation 0 differences. Documented by ATLAS in
`docs/operations.md` with what was not tested (other machine, logical dump, point-in-time recovery).

**Signed Persian amounts in the rebuilt app (05:06Z).** `.local/k/bidi.mjs` measures the drawn position
of unit and digits for every signed amount: `/fa/billing` 100 amounts, `/fa/admin` 1 amount, 0 wrong.

**Defect 28 — unreproduced seed failure.** ATLAS: 83 seed runs on emptied or recreated databases under
seven conditions (alone, racing a booting API and worker, against a running API and worker, recreated
database, 24 CPU burners, full `start.ps1`), 0 failures. ASTRA's own first-run seeds today: 4 of 4 clean
(04:26, 05:16, 05:18 and the perf stack). Two changes were made anyway: the seed's output is kept in
`.data/logs/seed.log` (bbce425, seen working in ASTRA's starts), and the database client now waits up to
10 s for a connection and 15 s per transaction instead of Prisma's 2 s / 5 s, which 44 of 46 transactions
were using (8e5efc7; ORION measured `P2028` after 2.0 s before and success after; per-call options still
win). Whether that was the cause is not known; the report stays open as a risk.

**Final quality gate (05:08–05:15Z)** on HEAD 8e5efc7: see "Quality gates per module".

**Final state (05:16–05:20Z).** `muxai_dev` emptied and started from nothing twice more (each: five
migrations, seed 55 / 0 / 0, `verify.ps1` 11 passed, 0 failed): once for the last Playwright run
(59 passed, 3 skipped, 0 failed; screenshots committed 1166657), once more so that the delivered demo
data holds no test leftovers. The 228-page sweep was repeated on that final stack: no console error, no
failed request, no overflow. 36 of its screenshots are in `docs/screenshots/final/`.
