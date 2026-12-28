# Commercial readiness

Owner: ASTRA. Written at the end of Phase 2 (2026-12-23/24, UTC). Evidence is in
[`SUPPLY_QA_REPORT.md`](SUPPLY_QA_REPORT.md) (sections named below as QA §n), the Phase 1 report
[`../QA_REPORT.md`](../QA_REPORT.md) and the guides in this directory. No status is claimed without
evidence.

Status vocabulary (S08):

- **Verified locally** — run and checked on the build machine (Windows 11, embedded PostgreSQL 18,
  Garnet as the Redis-compatible server, demo provider and synthetic supplier only).
- **Implemented but unverified** — the code exists and its automated tests pass, but the real
  counterpart was never contacted.
- **Blocked** — cannot be run here; the missing resource is named.
- **Owner action** — outside the repository.

No real supplier and no real AI provider was contacted in Phase 1 or Phase 2, and no paid request
was made. Every supplier in this build is the synthetic supplier, a local test fixture that is
labelled as demo wherever it appears and cannot be created in live mode.

## 1. What "ready" means today

**Ready for:** an internal demonstration and operator training on one machine with the demo
provider and the synthetic supplier.

**Ready for a controlled pilot only after** the blocked items H14–H16 are done and checked in the
target environment **and** H17 is done for every AI provider that is sold: no provider adapter has
ever called its vendor. Such a pilot means prepaid credit, workspace subscriptions and metered
providers, invited customers, limited credit, a spending cap at each vendor, and a daily
reconciliation with a named person and a stop rule when a difference appears. Supply routing stays
off in the pilot.

**Not ready for:** selling capacity from any real subscription supplier, and unattended commercial
operation. Supply routing is proven against the synthetic supplier only. Using a real supplier
needs, per supplier, the written authorization, the integration specification and programmatic
credentials (section 6), an adapter written from that specification, and the acceptance run of
`SUPPLIER_INTEGRATION.md` against the supplier's own test access. These are a procedure: the
software cannot check them (section 5, "What the software cannot enforce").

The correctness that does not depend on the environment is verified against the synthetic
supplier: agreement gating for capacity supply, request and concurrency limits under parallel load,
one charge per request, customer money and supplier capacity held and released separately, a fixed
subscription expense recorded once, and the ledger, procurement, capacity and inventory
reconciliations at zero at the end of the acceptance runs and of every chaos scenario (QA §4, §5).
After a crash every hold is accounted for: a request that was never sent is released
automatically; one that may have reached the supplier keeps its customer credit and its supplier
capacity blocked until an operator decides.

## 2. Release-candidate gates (S07)

| Gate | Status | Evidence |
|---|---|---|
| Tests 1–16 | Verified locally | QA §4: an own check by ASTRA for every test, beside the automated suites; gate S-G3 closed 20:14Z. Automated only: the five-minute, weekly and monthly windows of Test 7 (controlled clocks), and the Studio and fallback paths of Test 9. ASTRA’s checks over HTTP repeated on the final build (23:16–23:24Z): 96 passed, none failed, reconciliations zero |
| Full gate on the final code | Verified locally | QA §3 verification log, run `final-3` (22:11–22:38Z) on commit 8b1feb0, after which only documents changed: typecheck, lint, schema validation, build, and every test suite on a fresh database — api 1865 passed, 2 skipped by design, 0 failed; gateway 413, web 172, billing 78, synthetic supplier 22, ui 21, contracts 6. The run before it had six failures in one test that depended on the time of day; the test was corrected, no product defect (QA §3, §7) |
| Start from a copy of the committed tree | Verified locally | `git archive HEAD` into an empty folder, the start script without switches on the default ports: install, 7 migrations, build, seed, start; verify 16 of 16; the Phase 1 browser suite run from that copy 59 passed, 3 skipped by design, 0 failed; the Supply browser suite on the same commit 52 of 52 (ATLAS's run on its own stack, log read by ASTRA); every changed edit form seen in a browser sending only the changed field (QA §3, 22:39–23:28Z) |
| Upgrade from Phase 1 | Verified locally | Both Phase 2 migrations on clones of the frozen Phase 1 database, repeated on the final migrations at 20:25Z and on the final commit at 22:46Z: wallets, ledger legs and their sum, every Phase 1 table identical row by row on its Phase 1 columns; reconciliations zero (QA §3, §5). The fixture is the small Phase 1 demo database (828 rows) |
| Idempotency (H1) | Verified locally | QA §5; repeated after a kill in the chaos run (QA §4, Test 13) |
| Upstream pinning (H2) | Verified locally, automated only | Rebinding test in the gateway package; code read. No check across a real network |
| Chaos | Verified locally | Seven scenarios run by ASTRA, each 8 of 8 probes (QA §4, Test 13); repeated on the final code at 22:52Z with the same result |
| Performance | Measured on the build machine; no threshold was set | `docs/performance.md`: through supply routing to the synthetic supplier, 36–40 requests a second at 5, 20 and 50 clients, with 1 and with 10 accounts; first token p95 91 ms at 5 clients, about 1 s at 50; 4 refusals at the concurrency limit in 14,006 requests, no other error; reconciliations zero after every run. Throughput does not grow with clients or accounts: the limit is in MuxAI (about 122 database queries per request), not in the supplier |
| Leak check | Verified locally, for the list checked | No supply identifier, key or field name in: unary and streamed chat answers, both model lists, billing usage, overview, transactions, holds, the usage report and its exports, the transaction export, notifications, the workspace audit log and Studio conversations (QA §5). Not checked by hand: media, embeddings and the other dialect routes, failover error bodies; those rest on the adversarial suite |
| Mode | Verified locally | Live mode on an empty database holds no demo or synthetic resource and refuses to create one (QA §5) |

## 3. Hardening items (S08)

| # | Item | Status | Evidence and limits |
|---|---|---|---|
| H1 | Idempotency for synchronous `/v1` requests | Verified locally | Same key twice: the second answer carries the original request ID and charge, one supplier call, one usage record. Twelve at once: one served, eleven refused as in progress. Another body: refused. After a killed process: in progress until the request is closed, then completed with charge 0. Response bodies are not stored, by decision |
| H2 | Upstream destination pinning | Verified locally (automated) | Address checked at lookup time on every connection, no redirects followed; rebinding test passes. Not exercised against a real DNS server |
| H3 | Second factor for operators, optional for workspace admins | Verified locally | `test/identity/second-factor.test.ts`, `test/supply/inventory/second-factor.test.ts`, `test/supply/adversarial/sign-in.test.ts`; ASTRA in the browser: enrolment, wrong code refused, recovery code, step-up on a guarded supply action, audit entries (QA §5). Reset by another operator: tests only. Switching routing off and stopping an account never ask for a code, by design. In live mode (setting `OPERATOR_SECOND_FACTOR`, required unless set to optional) an operator without a second factor is refused on the guarded actions; in demo mode it is optional. Guarded since VEGA’s attack of 21:00Z (D33): everything that gives a person administrator rights over a workspace or hands a workspace to another party (admin invitations, role change to admin, resend, reactivation, linking a reseller); `test/supply/adversarial/operator-enrolment.test.ts`, `test/identity/admin-rights-second-factor.test.ts`. After a second review of every unguarded route (D36) also: changing an API key beyond its name, switching a provider, model or route back on or changing a provider’s address, options, supply type or agreement, putting a pool back into service or opening it or an account to another workspace, adding an account to a pool, activating a routing policy, a workspace’s supply profile, resolving a supply incident; `test/supply/adversarial/restart.test.ts` checks that the customer is really not served before the proof. The rule and what stays open by decision (deleting a workspace or user, raising rate limits, budgets and concurrency limits, creating things switched off) are in `docs/operations.md`, Second factor. An operator without a factor can still take operator rights away from others and suspend: stopping is open by design |
| H4 | Rotation of the credential encryption key and the API-key pepper | Verified locally | `test/identity/key-rotation.test.ts`; rehearsal run by ASTRA (QA §3, 20:12Z): every credential opens after rotation, used API keys move to the new pepper. An API key that is not used while the old pepper is still configured stops working when it is removed. Rehearsed on a copy with little data |
| H5 | Configurable alert thresholds; exchange rate with expiry | Verified locally | TERRA's suites in `test/billing`; the stale-rate warning is shown to operators. A rate that no operator has set or confirmed (the state after an upgrade from Phase 1) is shown as stale. It is a warning only: a stale rate still prices new payment requests |
| H6 | Sign-in throttling that cannot lock out someone else | Verified locally | `test/identity/sign-in-throttling.test.ts`: an attacker's failures from another address do not block the real user. Residual: a cross-network block remains, but it applies only on a network the user has not used in 30 days |
| H7 | CSRF secret not stored in clear; audit of profile edits and workspace switches | Verified locally | `test/identity/hardening.test.ts`, `sessions-and-audit.test.ts` |
| H8 | Content Security Policy; accessibility of the Supply section | Verified locally, with limits | Scripts run under a nonce; `style-src 'unsafe-inline'` remains because the framework injects inline styles. Headers asserted in `apps/web/test/headers.test.ts` and `test/isolation/headers.test.ts` and read from the running stack by ASTRA; no CSP violation in the console on the pages walked. Accessibility: keyboard and label pass by LUNA (her report), form fields and dialog controls tied to their errors. Not done: a screen-reader test |
| H9 | Operational visibility | Verified locally | Supply block on the operator metrics endpoint and the System Health screen (capacity, in flight, holds, sweeper lag, incidents, reconciliation differences); redaction proof in `test/ops`. Checked by ASTRA against the overview (found and fixed P2-13) |
| H10 | Backup, restore and upgrade procedures, rehearsed | Verified locally | `docs/operations.md`; rehearsal with timings run by ASTRA (QA §3, 20:12Z). The timings are for a tiny data set. Repeated on the final code (QA §3, 23:15Z) |
| H11 | Chaos and a 30-minute soak | Verified locally | Chaos: QA §4, Test 13. Soak (QA §3, 20:17–20:47Z): 30 minutes, 5 clients, synthetic supply, 25,880 requests, none refused or failed, p95 150 ms, no hold left, reconciliations zero, logs clean. API memory went from 312 MiB to 648 (highest sample 717): a 30-minute run cannot show whether it keeps growing, so watch memory in the pilot |
| H12 | Dependency audit, licence inventory, bill of materials | Verified locally | `docs/security/dependency-audit.md`, `licences.md`, `sbom.cdx.json`. 0 critical; `pnpm audit --prod` clean; 2 high and 2 moderate advisories in development-only packages, each explained as unreachable. Two proposed overrides were not applied (they would replace versions the Prisma CLI pins). The bundled PostgreSQL, Garnet, Node.js and .NET were not checked against any vulnerability database |
| H13 | Authorization matrix and leak tests over every route | Verified locally | VEGA's adversarial suite inside the full gate (`test/supply/adversarial`, `test/isolation`); ASTRA's leak check |
| H14 | Docker Compose, CI workflow, BullMQ driver | Blocked: Docker, a Git host, a real Redis | `compose.yaml` and `.github/workflows/ci.yml` are kept current but were never executed. Jobs run on PostgreSQL (pg-boss) here; Garnet has no streams |
| H15 | Reverse proxy with TLS, `Secure` cookies, trusted proxy hops | Blocked: a server with a domain | Procedure in `docs/operations.md` ("Behind a reverse proxy"); trusted-proxy parsing is tested (`test/identity/trusted-proxy.test.ts`), TLS is not |
| H16 | Outgoing mail against a real server | Blocked: an SMTP account | Local sink only |
| H17 | Real AI provider adapters | Implemented but unverified | Adapters and dialects for the providers in `docs/providers.md` pass tests against local mocks written from the vendors' documentation, not against captured real answers; no key and no budget was given, so none was called |
| H18 | Any real subscription supplier | Blocked: the supplier's integration specification, programmatic credentials and written authorization | Adapter template (`packages/gateway/src/supply/adapter-template.ts`), onboarding checklist and the list of required information in `SUPPLIER_INTEGRATION.md`; synthetic supplier as the reference implementation |

## 4. Features by scope tier (S01 §5)

| Tier | Feature | Status | Evidence |
|---|---|---|---|
| P0 | Agreement gating | Verified locally, for supply entered as capacity | Never-approved and suspended agreements: refused, supplier not contacted, nothing charged (QA §3 slice, Test 9, Test 10). The gate applies to sources of a capacity type; see section 5, "What the software cannot enforce" |
| P0 | Inventory and lifecycle | Verified locally | Test 1: 50 subscriptions, every transition including the refused ones |
| P0 | Credential vault | Verified locally | Encrypted at rest, read returns kind and last four characters only; one key belongs to one account (D6–D8); rotation H4. A lost encryption key means every credential must be entered again |
| P0 | Quota engine with shared groups | Verified locally | Tests 4, 5, 7, 14; vectors C1–C10 |
| P0 | Capacity reservation with crash recovery | Verified locally | Tests 6 and 13 |
| P0 | Pool routing: round robin, weighted, priority, dedicated, capacity-aware | Verified locally | Tests 2, 3, 9 by hand (exact shares, also with 20 parallel clients); priority and capacity-aware by NOVA's suite |
| P0 | Failover rules | Verified locally | Test 10: before content fails over with one charge; after content no replay; a policy restriction stops the whole group |
| P0 | Fixed-cost accounting recorded once | Verified locally | Test 12: one expense row per term before and after about 7,000 served requests; book equals report |
| P0 | Supply UI: suppliers, subscriptions, pools, routing | Verified locally | Walked by ASTRA in en and fa; browser suites by ATLAS |
| P0 | Synthetic supplier | Verified locally | Its own counters are the witness in Tests 2–7 |
| P0 | Zero regressions | Verified locally | Test 16 |
| P1 | Remaining strategies and hybrid policies | Verified locally (automated) | `test/supply/routing`, gateway package |
| P1 | Routing simulator | Verified locally | Used in Test 9; preview in the pool dialog |
| P1 | Incidents and health classification | Verified locally | Suites; Incidents screen opened by ASTRA |
| P1 | Unit economics | Verified locally | Test 15: equal to the nano-USD with a recomputation from the rows |
| P1 | Renewals and procurement planning | Verified locally | Suites; Renewals screen opened by ASTRA; the term rule for planning rates (D16, D21–D23, D30–D32). MuxAI never renews or buys anything by itself |
| P1 | Usage analytics screens | Verified locally | Test 14 on the Usage screen; SOL's real-data pass |
| P1 | CSV import and export | Verified locally | Test 1: a file with a key column is refused as a whole; dry run, import, repeat; export without keys |
| P1 | Bulk operations | Verified locally (automated) | ORION's and VEGA's suites; not walked by ASTRA by hand |
| P1 | Adapter template and supplier guide | Implemented but unverified | No real supplier to write an adapter for |
| P2 | Seasonality, payment-currency generalization, BullMQ verification | Not built | Out of scope for this release |

## 5. Known limits of this release

What the software cannot enforce (operator rules)

- **A subscription key entered as an ordinary metered provider** is outside the agreement gate and
  the capacity engine: metered supply under public API terms needs no agreement (every Phase 1
  route), and the software cannot tell what kind of key it was given. Rule: capacity bought as a
  subscription is entered only under Supply, never under Providers.
- **A subscription account can be connected through a generic provider kind** (for example an
  OpenAI-compatible endpoint) without a supplier-specific adapter. Then there is no connection
  check and no usage report, failures are classified by HTTP status only (403 is treated as a
  policy restriction, 429 as used-up capacity), and an operator can move the account to READY and
  ACTIVE by hand. Rule: no real supplier is put into service before its adapter and acceptance run
  exist (H18).
- **Approving an agreement records a document reference**; that the document exists and says what
  the agreement record says is the approver's responsibility.
- Use of the same subscription outside MuxAI is invisible unless the supplier reports usage. Use
  the subscription through MuxAI only, or define the quota with a safety margin.

Capacity and routing

- Request counts and concurrency never pass their limits. A token window can end above its
  allowance when a request uses more than was reserved for it: usage is always counted, also
  beyond the allowance, and nothing more is admitted until the window resets.
- A request beyond the concurrency limit is refused, not queued.
- About 122 database queries per served capacity request; 36 to 40 requests a second on the
  build machine whatever the number of clients (5 to 50) or accounts (1 or 10). Not reduced in this
  release: more load only waits longer.
- A request killed after it reached a supplier keeps its customer hold and its capacity
  reservation until an operator decides; nothing is released by guesswork. Operators get a
  notification once a day while any such hold is waiting; the worker must be running for holds to
  be parked at all.
- The capacity figure on System Health measures the first 500 accounts, and its fullest window may
  belong to an account that is not in service; the Supply overview is the figure to act on.
- A stream the customer leaves, or that the gateway times out, books the whole reserved estimate
  against the supplier's capacity (an upper bound, marked as estimated); the customer pays only for
  what was delivered.
- An account with a full quota window still shows as ACTIVE; the overview lags a used-up quota by
  up to 60 seconds.
- Two different keys of one account at the supplier cannot be told apart by MuxAI: the supplier
  account reference entered by the operator is what links them.

Accounting

- A fee recorded on a later term that already has a rate version changes nothing until a rate is
  published for that term. A card with only stated rates continues into a dearer later term. A
  renewal of another length or plan reuses the old allowance; the operator is notified to review.
- A month with about 200,000 requests on one account closes in about 7 seconds; the close holds
  that account's book for that time and other entries answer "busy, try again".
- The exchange rate is entered by an operator; there is no rate feed. A stale rate warns and does
  not block.

Operations

- A restore from a backup also restores the supply state of that moment: an agreement suspended
  since the backup is approved again, enforcement holds placed since are gone, counted quota usage
  is set back. See section 7.
- Notifications about rates after a renewal, about margin breaches and about a provider's health
  change are sent in process; a crash at that instant loses the notification, not the audit entry.
- After five conflicts in a row the summary audit entry of a CSV import can be missing (an error is
  logged; the rows exist).
- A media result whose final write is refused for 43 seconds is charged and marked `WORKER_LOST`;
  the log names the stored objects. If storage fails for that whole time the customer is charged,
  the job shows FAILED and no file is kept; an operator refunds the usage record by hand.
- Deleting a user can answer 409 once in a rare race with that user's sign-in; nothing is half
  stored and the repeat works.
- The secret-text rule misses about 3 in 2,000,000 random keys pasted into a note field.
- PowerShell 7 was not tested; the scripts were run with Windows PowerShell 5.1.

## 6. What each real supplier must provide

Per supplier, before any engineering (`SUPPLIER_INTEGRATION.md`, items 1–8): written authorization
with a document reference; the integration specification; programmatic credentials of a documented
type and what one key covers; quota and usage endpoints with windows, units, scopes and reset
times; the exact enforcement answers; a free connection check or the statement that there is none;
commercial terms; data-handling terms. No supplier has been named, so for every supplier all eight
are missing. Portal passwords, browser sessions and copied tokens are never accepted.

## 7. Before commercial activation

In the target environment

1. Run the stack behind a reverse proxy with TLS and check cookies, trusted hops and the CSP there
   (H15); run Compose or the chosen process manager and the CI workflow (H14).
2. Connect a real SMTP server and send every mail type once (H16).
3. Generate fresh secrets (`CREDENTIALS_ENCRYPTION_KEY`, `API_KEY_PEPPER`); store
   the encryption key apart from the database backups; rehearse backup and restore on real data
   sizes; set up off-site backups and monitoring on the metrics endpoint.
4. Start in live mode on an empty database, create the first operator with the command, turn on
   the second factor for every operator (in live mode the guarded actions refuse an operator
   without one; do not set `OPERATOR_SECOND_FACTOR=optional`). Enrolment asks only for the
   account's password, so each operator enrols right after the account is created, before the
   password has been used anywhere else.
5. For each real AI provider to be sold — a condition of the pilot, not a later step: name it, give
   keys and a budget; run one plain, one streamed, one tool and one failing call and compare the
   recorded cost with the vendor's figures (H17). Set a spending cap at each vendor and hard credit
   limits for the pilot customers.
6. Keep supply routing off until, for that supplier, the eight items of section 6, the adapter and
   the acceptance run exist, and only then approve an agreement in the system (H18).
7. Name the person who, every day: runs the four reconciliations and stops selling when one shows a
   difference; looks at the held requests and capacity reservations that wait for a decision (the
   daily notification and the System Health figures); checks that the worker is running.
8. After any restore from a backup: keep supply routing off; re-apply every agreement suspension
   and enforcement hold made since the backup; compare the quota usage with each supplier; only
   then enable routing again. Re-check payments, API keys and members as `docs/operations.md` says.
9. Run a load test on the target hardware; the figures in `docs/performance.md` are for the build
   machine.
10. Re-run the dependency audit; decide on patched PostgreSQL and Redis builds.

Owner actions outside the repository

- Written supplier authorizations and their document references.
- Terms of service, privacy notice, data-processing terms.
- Tax and invoicing requirements of the jurisdictions served.
- An independent security review and penetration test.
- Who approves agreements and payments, and who holds the second factor recovery procedure.

## 8. Phase 3: GLM, DeepSeek, Qwen and Kimi supply

As of 2026-12-24 (BUILD_STATE, 04:27Z). Sections 1 to 7 describe the Phase 2 release; where this
section differs, it is the newer statement. Test results belong to the Phase 3 QA report.

**No real seller was contacted, no real credential was used and no paid request was made.** Nothing
is verified live. The owner reports agreements with independent suppliers; none has been entered as
an agreement record.

### Verified locally

On the build machine, with mocks written from the sellers' public documentation and the synthetic
contracted fixture:

- The bundle path end to end through the application's routes, including a non-renewing bundle and
  real overflow accounting.
- Wire-contract tests for GLM, DeepSeek, Qwen, Kimi and the contracted adapter.
- The lead's acceptance over HTTP: a bundle-only stop without and with the seller-stop
  confirmation, a hybrid cap under parallel load, a seller group cap, weighted distribution, and the
  refusals of section "Refusals an operator can meet" of
  [SUPPLIER_INTEGRATION.md](SUPPLIER_INTEGRATION.md). Capacity invariants and the procurement
  reconciliation were clean afterwards.
- The synthetic profile is offered in demo mode and not in live mode; the live smoke command
  refuses without authorization.

The lead's browser pass in Persian and English passed (04:36Z), after one defect (the Service tab
crashed on a reset time) was fixed and seen fixed. The browser suites were then run on 2026-12-24,
each on a fresh stack and database, against the synthetic supplier only, in desktop and mobile,
Persian and English: `tests/e2e/specs/supply/` 80 passed, 0 failed, 0 skipped (it contains the
connection journeys: bundle only, hybrid against a cap, a hybrid priced in the console whose unknown
split the operator states, and the missing account reference); the Phase 1 suite 59 passed, 3
skipped, 0 failed. The first-load subscription race found in that run was subsequently fixed
in `6608426`. See the latest acceptance in [PHASE3_QA_REPORT.md](PHASE3_QA_REPORT.md).

### Blocked, and by what

| What | Blocked by |
|---|---|
| Any call to a real seller, live smoke included | The owner's authorization of the same day, a credential and a budget |
| Live independent seller verification | The `contracted-chat-v1` preset supports compatible sellers. No seller specification, key or pilot result has been supplied. |
| Verification of a GLM bundle or a Qwen key | No free check is documented; attestation only, never shown as verified |
| Confirming that a stop of a real seller holds | No documented switch or usage call for Z.ai's bundle |

### What a real seller must provide

- A documented programmatic credential and address (never a portal password, session or cookie).
- Evidence of usage or balance that can be compared with MuxAI's figures.
- Overage behaviour in writing: does it stop when the bundle is used up, and how is that switched.
- The permitted customer scope, data policy and whether capacity may be pooled or resold.

The full list is in `SUPPLIER_INTEGRATION.md`, "What a new seller must provide".

### First live pilot

1. Record the agreement and approve it, with its document reference.
2. Use the seller's profile, or a negotiated origin approved on the agreement.
3. The owner authorizes the live smoke command for that day, with a hard budget
   (`pnpm smoke:live`, `tests/live-smoke/README.md`). A negotiated address is not covered by it.
4. Serve one real route with a small cap and reconcile it against the seller's own bill. Only then
   may it be called commercially tested.

Known limits are listed in `SUPPLIER_INTEGRATION.md`; the operator rules of section 5 still apply,
since a key MuxAI does not know can still be entered under Providers. One more for hybrid supply: at
the end of a bundle under concurrent load more requests are `UNKNOWN` and wait for an operator to
state the seller's cost. The split is never guessed, and the cap is not understated, at the price of
manual work, with one known exception: a quota marked metered while an unpriced request is already
on its way, and reservations made before that rule, can end `UNKNOWN` with no amount on any cap (the
stated cost is then booked on the request, not on a cap). Without a metered rate on file a hybrid
account serves nothing (D-P3-18). The reconciliation list does not show in advance that a request
waits for its capacity reservation; the operator learns it from the refusal
`CAPACITY_IN_RECONCILE`.
