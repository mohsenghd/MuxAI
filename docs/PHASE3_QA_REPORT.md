# Phase 3 QA report — GLM, DeepSeek, Qwen, Kimi supply

Owned by ASTRA. Only what was actually executed is recorded. Requirements: `docs/PHASE3_SPEC.md`.
Plan, decisions D-P3-1 to 16 and the acceptance map: `docs/planning/phase3/T01-plan.md`.
Per-product status: `docs/PROVIDER_MATRIX.md`. What blocks commercial use: `docs/COMMERCIAL_READINESS.md` §8.

**Nothing in this report was verified against a real seller.** No real supplier or provider was
contacted, no real credential was used, no paid request was made, nothing was procured or deployed.
"Verified live" is empty for every product. A generic compatible adapter that passes its wire tests
verifies no seller's subscription. Every result below is against local fixtures: the synthetic
supplier (`tests/fixtures/synthetic-supplier`, its contracted part counts what it would bill) and
recorded wire fixtures of the documented protocols.

Phase 3 ran from 2026-12-24T00:07Z. Times are UTC.

## 1. Original Phase 3 team (before the independent Codex review in §9)

| Name | Role in Phase 3 | Model reported by the agent |
|---|---|---|
| ASTRA | orchestration, contracts, review, own test runs, acceptance, browser pass | Fable 5.2 (main session) |
| NOVA | gateway package, GLM route, contracted adapter, routing and distribution | Opus 5.6 (`claude-opus-5-6`) |
| ORION | inventory, connections, both migrations | Opus 5.6 |
| VEGA | capacity engine, overage gate, synchronization, attack round | Opus 5.6 |
| TERRA | bundle accounting, overflow cost, three-way reconciliation, exposure | Opus 5.6 |
| SOL | DeepSeek, Qwen, Kimi profiles, Studio on contracted capacity, analytics | Sonnet 5.6 (`claude-sonnet-5-6`) |
| LUNA | Add Connection wizard, Service tab, overage and distribution screens, texts fa/en | Sonnet 5.6 |
| ATLAS | contracted fixture, seed, live smoke command, browser journeys, documents, runbook | Sonnet 5.6 |

No Haiku, no built-in agent, no model substitution. One process slip: at about 00:59Z seven
engineers ran at once for a few seconds (limit six); one was stopped 4 s after its start.

## 2. Gates

| Gate | Result | Evidence |
|---|---|---|
| T-G1 contracts and baseline | PASSED 00:13Z | contracts 0.3.0 typecheck (contracts, gateway, api); baseline gateway 413 and contracts 6 green at 00:08Z |
| T-G2 GLM bundle vertical slice | PASSED 04:05Z | slice over HTTP only on the contracted fixture with the real inventory, capacity engine, billing and router; non-renewing bundle; real overflow |
| T-G3 four families and the contracted path, wire tests | PASSED 04:05Z (code and local fixtures only) | gateway package with the wire-contract tests of GLM, DeepSeek, Qwen, Kimi and the contracted adapter |
| T-G4 console journeys fa and en | PASSED 04:36Z | ASTRA's own browser pass (§6) after one defect was fixed and seen fixed |
| T-G5 full gate, regression, final acceptance | see §9 | |

Migrations (ORION, additive): `20261224003850_phase3_supply_connections` and
`20261224010518_phase3_standby_and_overflow_corrections`. Proven by ASTRA on the Phase 1 dump
(`node .local/p2-upgrade.mjs` + compare): 5 → 9 migrations, 55 tables, 828 rows, no row different, no
type changed, 162 ledger legs with the same total (55226631240). Applied to `muxai_dev` with
`pnpm db:migrate` (7 → 9). `muxai_dev` was not reset in Phase 3 (a reset is destructive and was not
authorized).

## 3. ASTRA's own runs before the final gate

Each API suite alone on a fresh database built from the migrations (`bash .local/astra-verify.sh`).

| When | What | Result |
|---|---|---|
| 02:30Z | `test/supply/inventory` + `adversarial/one-seller-account.test.ts` | 18 files, 146 passed |
| 02:49Z | API typecheck; gateway package; `test/gateway`; `test/supply/routing` | clean; 33 files 594; 17 files 185; 8 files 177 passed |
| 02:52Z | web; billing package; `test/supply/economics`; `test/billing`; `test/studio` | 245; 90; 147; 274; 78 passed, 1 skipped |
| 02:57Z | `pnpm lint`; fixture; e2e typecheck | exit 0; 35 passed; clean |
| 03:04Z | `test/supply/inventory`; `supply-keys`; `addresses`; `one-seller-account` | 139; 11; 8; 14 passed |
| 03:23Z–04:05Z | **full gate p3-g1**, alone | typecheck, lint, prisma validate, build exit 0; contracts 6, ui 21, fixture 35, billing 90, gateway 596, web 247 passed; API 203 files: 200 passed, 2 failed, 1 skipped; 2268 tests: 2253 passed, **13 failed**, 2 skipped (§5, D-11) |
| 04:29Z | web after the browser-pass fixes: typecheck, tests, eslint | exit 0; 24 files 253 passed; exit 0 |
| 04:55Z | `adversarial/addresses.test.ts` alone | 8 passed |
| 04:57Z | billing package (money guard) on TERRA's change | 90 passed |

Runs that were discounted: two mass failures of the routing suite (25 and 110 failures) at about
01:40Z happened while engineers were editing shared files during ASTRA's run; every suite was run
again on a quiet tree.

## 4. Acceptance over HTTP on the integration stack (ASTRA)

`node .local/p3-accept.mjs` against API 4000, web origin 3000, synthetic supplier 4500, database
`muxai_dev` (not reset; the run pauses the seeded shared pool while it works and puts it back).
A MuxAI API key of the funded demo workspace sends every request. The contracted fixture's own
counters are the witness. One full run 04:19:07Z–04:20:30Z: **42 passed, 0 failed** (to be repeated
on the final build, §9).

| Section | Spec | What was seen |
|---|---|---|
| `bundle` | bundle-only, no overage | without the dated seller-stop confirmation the account is refused (`OVERAGE_CONTROL`, gaps `NO_SUPPLIER_HARD_STOP`, `STALE_SNAPSHOT_ALLOWED`, `NOT_EXCLUSIVE_USE`) and no request reaches the seller; with it, 30 parallel requests on a bundle of 12 → exactly 12 served, seller 12 of 12, overflow units 0, billed 0; MuxAI counted 12, holds 0; 12 charges |
| `hybrid` | capped hybrid | bundle 300 tokens, agreement cap 0.0001 USD, 400 requests from 8 clients → 215 served; seller billed 98,050 nano-USD (≤ 100,000); MuxAI booked 97,760 and kept 1,410 open for 3 requests around the end of the bundle whose split is unknown (flagged INCOMPLETE, never guessed); after the operator closed them with the seller's bill, cap and billing both say 98,050 and nothing is open |
| `group` | 100 + 100 under a group cap of 120 | 200 requests from 20 clients → exactly 120 served; seller group 120 of 120 (60/60); the seller never had to refuse; 120 charges |
| `weights` | 50/30/20, preview without spend | preview of 100 → 50/30/20, seller counters and usage records unchanged; 200 sequential → 100/60/40 exactly; 500 from 20 clients → 250/150/100; a paused account gets nothing more at once |
| `refusals` | one seller account never counts twice; portal login never serves | `REFERENCE_MISSING`; the same reference in another spelling → `REFERENCE_TAKEN`; a supply key under Providers → `CREDENTIAL_BELONGS_TO_SUPPLY`; portal-login-only → `PENDING_TECHNICAL_ACCESS`, never active; a Kimi coding-plan address under Providers → `INTERACTIVE_PLAN_ADDRESS`; the key is in no answer read |
| `p2weights`, `p2group` | Phase 2 path unchanged | 150/90/60 exact; group limit 120 → exactly 120 |
| after all | | capacity invariants 0 rows; economics reconciliation `ok: true`, no differences |

Also: `pnpm smoke:live` → exit 2, "not authorized: MUXAI_LIVE_SMOKE_AUTHORIZATION is not set (off by
default). Nothing was called."; `supplierProfiles('demo')` lists 9 profiles including the synthetic
one, `supplierProfiles('live')` 8 and none synthetic. The fixed $120 term with $230 attributed net
revenue → $110 gross profit, 47.83 % is asserted in TERRA's economics suite (in every gate run), not
repeated over HTTP.

## 5. Defect log (Phase 3)

Found by VEGA's attack round unless stated; each was fixed by its owner and is covered by a test.

| # | Defect | Owner | State |
|---|---|---|---|
| D-1 | One seller account counted twice: the same reference in another spelling (case, invisible characters, full-width), under a second supplier record, a former reference of a live account, and a `contracted_supplier` row without its connection record going around the seller-stop gate. In three of them the fixture billed 480 tokens beyond a bundle. | ORION | Fixed: all four refuse; references compared NFKC, invisible characters removed, case-folded; unique per supplier and per profile seller |
| D-2 | A seller-stop confirmation that ran out, or a seller report of money, between hold and call did not stop that request. | VEGA | Fixed in `markDispatched` |
| D-3 | One key could be a provider key and a supply key at once. | ORION, NOVA | Fixed both ways (contracts 0.3.9; `CREDENTIAL_OF_PROVIDER`, `CREDENTIAL_BELONGS_TO_SUPPLY`) |
| D-4 | An interactive-plan key (`sk-kimi-`, `sk-sp-`) was accepted by a generic provider at the vendor's address. | NOVA | Fixed (`INTERACTIVE_PLAN_KEY`) |
| D-5 | A provider could be created and enabled at an interactive-only address (GLM Coding Plan, Kimi Code, Token Plan). | NOVA | Fixed (`INTERACTIVE_PLAN_ADDRESS`) |
| D-6 | `approvedOrigins` accepted loopback, private and metadata addresses. | ORION | Fixed (`ADDRESS_NOT_ALLOWED`, https only) |
| D-7 | A stop of the pool, a member, the connection, a mapped model or the workspace list did not stop requests already past their eligibility check. | VEGA | Fixed in `markDispatched` (`late-stop.test.ts`) |
| D-8 | The account reserve of a routing policy had no useful bound under simultaneous requests (5,000 with 3,000 kept back: 4,988 held). | VEGA, NOVA | Fixed: the engine keeps it on locked counters (contracts 0.3.10/0.3.11) |
| D-9 | In demo mode a connection on an official profile would have called the vendor host (found by NOVA). | NOVA | Fixed before capacity is reserved and again in the adapter |
| D-10 | A valid FIXED account on a HARD_STOP profile was refused activation (found by ORION). | ORION | Fixed |
| D-11 | Gate p3-g1: 13 failures in the two `waiting-holds` files. Cause 1 (product, TERRA): an operator could never finish a request that billing holds as UNKNOWN when the engine closed it as all prepaid or never opened it. Cause 2 (tests): suites left such requests on the shared database. | TERRA; NOVA, VEGA for the test files | see §9 |
| D-12 | The Service tab of a supplier subscription crashed the page when a quota window had a reset time (`Intl.DateTimeFormat` with `dateStyle`/`timeStyle` and `timeZoneName`). Found in ASTRA's browser pass; the render test had no such window. | LUNA | Fixed, seen fixed in the browser; the test now reaches every formatter |
| D-13 | The account dialog offered quota groups of other agreements (the server refused them). Found in the browser pass. | LUNA | Fixed |
| D-14 | Contracted connections were listed on the ordinary Providers page and in the route form of Models (the server refused every change with `MANAGED_UNDER_SUPPLY`). Found in the browser pass. | LUNA | Fixed |
| D-15 | A stated cost was given whole to the serving attempt and zero to another open one (found by TERRA in its own code). | TERRA | Fixed |
| D-16 | A request sent beyond a used-up limit whose limit got new room before the result was booked (next window, top-up, rolling use aged out) was closed as all prepaid with cost 0. Found by VEGA while attacking D-11's fix. | VEGA | Fixed: `UNKNOWN`, worst case open on the cap (`roomIsNew`) |
| D-17 | A request settling while another still held the rest of the bundle was booked as `KNOWN` metered although the seller may have put it on the bundle (cap never too low, split wrong, bundle too empty). Reproduced by VEGA. | VEGA | Fixed by decision D-P3-17: `KNOWN` only when the limit is consumed; the doubtful part is counted on the bundle and open on the cap |
| D-18 | An account declared metered-overflow with no metered rate, or with an unpriced kind of usage, was admitted while the request fitted; use beyond the estimate then reached no cap. Reproduced by VEGA. | VEGA, ORION, LUNA | Fixed by decision D-P3-18: refused `overage_uncontrolled`; gap `NO_OVERFLOW_RATE` (contracts 0.3.12) at activation, routing on, connection enable and in the Service tab |
| D-19 | The cap could be UNDERSTATED: a lost request swept at its estimate (100), a later request booked `KNOWN` metered, the late result (40) freed 60 on the bundle that the seller no longer had, the next request passed as prepaid — cap 100 where at least 160 was true. Reproduced by VEGA. | VEGA | Fixed: what a request in `RECONCILE` is counted with is open like a hold; random test against a seller serving in its own order |
| D-20 | A request whose own held room was used by a parallel one was booked `KNOWN` metered; an operator's KEEP_ESTIMATE or CONFIRM_USAGE left a lost request prepaid although others had used its room. Found by VEGA. | VEGA | Fixed |
| D-21 | The console could not enter metered overflow rates: "Set planning rate" had no field for `overflowUnitCosts`, so a hybrid account could be set up only through the API (ASTRA's acceptance had used the API). Found by LUNA. | SOL, LUNA | Fixed: fields for the account and per model, pre-filled, a column in the rate table; the gap's remedy names them |
| D-22 | With no metered rate on file the reconciliation list showed a worst case of $0.00 and every stated cost answered 409 until confirmed. Found by TERRA. | TERRA | Fixed: no bound and no exposure figure for that case only |
| D-23 | A cost stated in billing for a lost request before its capacity reservation was resolved was booked but never reached the cap. Found by VEGA. | TERRA, LUNA | Fixed by ASTRA's ruling: 409 `CAPACITY_IN_RECONCILE` until the capacity is resolved; text and link in the dialog |
| D-24 | Three ways around that guard, reproduced by VEGA on real PostgreSQL: (1) a killed process (no usage record, no attempts) — the hold route booked a cost past the guard and left an open cost on the cap that nobody could close, a release kept the cost only in the audit log, and a release without a cost left the worst case on the cap for good; (2) a late result between the guard's read and its commit opened a cost nobody could close; (3) a cost was taken while the reservation was still HELD when it had no overflow row. | TERRA | Fixed: reservations found by request id and recorded as attempts, rows locked in id order and read after the lock, `OVERFLOW_NOT_OPEN` for HELD; six permanent tests by VEGA (four through a killed API process), all failing on the old code |

A wrong diagnosis by ASTRA, corrected: 44 deadlocks on `suppliers` in the database log were read as a
lock-order defect (04:07Z). ORION traced them to `test/supply/inventory/database-conflict.test.ts`
(Phase 2), which deadlocks two supplier rows on purpose to prove that a deadlock answers 409
`CONCURRENT_CHANGE` (4 per run). No product change.

Attack parts with nothing found: money twice or not at all; second factor and odd bodies; workspace
isolation; weights under 20 clients; the preview changing any table or Redis key.

## 6. Browser pass (ASTRA, built-in browser, seeded operator)

Persian: Add Connection wizard (four presets and the contracted supplier; interactive-only and
metered products say so; nothing preselected; the address is never typed) → connection created
switched off → account with its seller reference → credential (write-only; the dialog names the
address the key goes to) → free connection check ("اتصال برقرار است. این به معنی داشتن مجوز نیست.")
→ Service tab lists why the account cannot serve, each with its remedy → seller-stop confirmation
(24 h) → status active → routing on → connection on. Term, bundle quota, cost rate, model and pool
were set over HTTP. Then 25 requests with a MuxAI key: 20 served, 5 `no_eligible_route`; the seller
counted 20 of 20, overflow 0. Also seen: routing simulator with a reason per source and the
100-request forecast; pool page with weights, drain state and cause, 100-request preview, configured
against observed shares.

English: connection page; Service tab (100 %, 20 / 20, next reset with its time zone); "Refresh quota"
turns the figure from "Estimated" to "Reported by supplier · Live"; Reconciliation tab (customer
money journal = charged, "Incomplete: not confirmed" while the seller gave no figure); Providers page
without contracted connections.

Seen and left as they are: a reason containing "pass: …" is refused as confidential text; under
"Remaining cost exposure" a bundle-only account shows cap figures as "Not known" beside "Metered
overflow: Not authorized".

## 7. Changes to existing tests

No test was deleted or weakened. Changed, each read by ASTRA:

- `test/gateway/operations.test.ts`: 14 kinds are offered under Providers; `contracted_supplier` is asserted not to be.
- `test/supply/inventory/directory.test.ts`: the account view carries `overage: null`.
- `test/supply/inventory/identity.test.ts`, `single-connection.test.ts`: a former reference of a live account stays taken — `REFERENCE_TAKEN` where `ENFORCEMENT_HOLD` was expected (both 409; stricter). One constant key made unique per run.
- `test/supply/routing/slice.test.ts`: capacity invariants are compared with the file's own start (`leftovers.ts`); the byte comparison skips the queue library's heartbeat table.
- `test/supply/capacity/settlement.test.ts`: the list of registered jobs includes the balance synchronization job.
- `test/studio/contracted-supply.test.ts` (new in Phase 3): rebuilt on the operator routes.
- Fixtures were given the new required fields of the DTOs.
- `test/supply/inventory/connections.test.ts` (hybrid account): it asserted that the overage gate is
  NOT asked for a hybrid account — the defect D-18 itself. It now asserts that activation, routing
  on and connection enable each ask.
- `test/supply/economics/engine-overflow.test.ts`: `unpriced()` arranged a state that D-P3-18 now
  refuses; it is arranged through the path still reachable (a limit marked metered while the request
  is on its way) and the real engine answers `UNKNOWN` where the test used to invent the answer.
  The two rows "closed as prepaid by the sweep" expected a cost to be accepted while the capacity
  reservation was in `RECONCILE` (D-23); they became four rows with the capacity settled first,
  every billing assertion kept, plus rows for the refusal.
- `test/supply/capacity/books.test.ts`, `test/supply/adversarial/overflow-money.test.ts`,
  `test/supply/adversarial/waiting-holds.test.ts`: re-arranged to "capacity first, then the cost";
  `overflow-money` keeps the old expectation (one 200, three 409) after the capacity is resolved and
  adds four parallel 409 with nothing changed before it.
- `expectOneTruth` (`adversarial/contracted-world.ts`): the bundle-alone assertion was relaxed for
  one concurrent test during the work on D-17 and restored for every caller once the engine was
  fixed; five bounds were added (measured bundle use ≤ the seller's, KNOWN metered units and cost
  ≤ the seller's plus estimates, KNOWN + UNKNOWN units ≥ the seller's metered units).
- `test/supply/adversarial/addresses.test.ts`: the witness counted sockets of accounts left by
  earlier files (one failure in a long ordered run, reproduced with 96 such accounts). It now
  records every request and socket and attributes each; anything not clearly another account's
  counts against the account under test. Not a product defect.
- `test/supply/adversarial/one-seller-account.test.ts`: "two operators at once" also asserts the
  codes (`OK`, `REFERENCE_TAKEN`).
- Suites that send requests beyond a bundle close what they leave open before they leave the shared
  database (`test/supply/open-overflows.ts`, `capacity/leftovers.ts`, `World.stop()`); a leftover
  that nobody can close throws with its ids.

## 8. Known limits after local follow-up

- A reference written in look-alike letters of another script counts as another reference; a reference rests on the operator's word.
- A second key of a seller account entered under Providers is not recognizable unless the inventory knows it.
- An account moved to a connection of another seller forgets its earlier seller.
- China platform hosts (`open.bigmodel.cn`, `api.moonshot.cn`) are not in the registry: plan addresses and plan keys there are not recognized.
- One provider whose stored key cannot be decrypted blocks storing supply credentials (503 `PROVIDER_CREDENTIALS_UNREADABLE`) until it is replaced.
- The model list does not ask the quota engine; a model switched off in the catalogue itself does not stop requests already past their check and is no stop cause in the drain view.
- For units the gateway cannot convert (credits, a seller's own units) the engine can refuse what the planner accepted.
- `https://api.z.ai` is accepted as an approved origin (the ordinary API shares the host with the Coding Plan); the adapter checks the full address at call time.
- A seller invoice can establish an unexpected charge without revealing the split of units.
  Reconciliation can still flag differences in the units even after the money has been recorded.
- Between hold and dispatch a stop takes effect at `markDispatched`; measured window on this machine: 1 client 14–24 ms, 20 clients 92–154 ms median, 60 clients 484–842 ms median, longest 1286 ms. A local figure, not a guarantee.
- The account list reads the capacity view per account.
- Hybrid supply costs manual work by design (D-P3-17): while a bundle runs out under concurrent
  load, and after a lost request, more requests are `UNKNOWN` and wait for an operator to state the
  seller's cost; an `UNKNOWN` request counts with all its usage against the seller's quota figure,
  so the three-way comparison shows `DIFFERENCES` where the seller metered part of it. How many
  more requests become `UNKNOWN` under load was not measured.
- A single unpriced kind of usage (for example an image) is found only when a request arrives.
- The metered marking of a quota cannot be changed after creation (archive and add again).
- The reconciliation list does not show in advance that a request waits for its capacity
  reservation. The operator learns this from the refusal, which links to the relevant entry.
  An unpriced attempt can still make the worst-case cost unknowable.
- A hold of a killed request that was released before D-24 was fixed leaves its open cost on the
  cap with nothing to close it through (old data only; none exists outside test databases).
- A release with a supplier cost above zero now writes a usage record (outcome FAILED, charge 0),
  also on ordinary accounts: the cost of supply is booked once instead of living in the audit log.
- Many web files do not pass `prettier --check`; formatting was never part of the gate.

## 9. Final gate and final acceptance

### Independent local review of 54686d6

The earlier full run in `.local/gates/p3-final-0957` recorded successful type checking, lint and
Prisma validation. Its API test log stops mid-run. No complete suite result is recorded there.
The independent checks below use isolated databases, a separate Redis prefix and synthetic upstream
services. They do not establish that a live seller accepts these requests.

| Local review started at 54686d6 | Result | Evidence |
|---|---|---|
| API, isolated migrated PostgreSQL database `muxai_test_astra_review_02` | 229 passed in 15 files | `.local/astra_review_02.txt`. Includes the previously failing planning-rates check, contracted routing, Studio, account identity, seller stop, late stop, open splits, overflow money, unpriced overflow, engine and bundle costs, waiting holds, write-ahead, credentials and weighted distribution. |
| Browser, isolated database `muxai_test_astqa03`, ports 3222/4242/4241 | 28 passed in 5.3 minutes | `.local/astqa03.log`. Playwright `connections.spec.ts` and `journeys.spec.ts`, English and Persian, desktop and mobile. Covers enrolment, pending technical access, bundle, capped hybrid, a split settled by an operator and a missing seller reference. The Persian 375 px wizard screenshot was also inspected. |

Both runs began before the handoff edits. They are a baseline for comparison. The demo jobs used
synthetic accounts only. Logs in `.local` are machine-local and excluded from source control.

### Follow-up on the working tree, 2026-12-24

| Check | Result | Local evidence |
|---|---|---|
| Playwright, isolated `muxai_test_astqa04` | 28/28 in 5.3 minutes | `.local/astqa04_pw.log`. Both supply specs, both languages, mobile and desktop. The isolated stack exited cleanly. This browser run predates the last planning-rate, selector, route-cost and subscription pagination changes. Those changes were reviewed separately. |
| Mobile operator wizard | Passed, Persian and English | Inspected the new `contracted-chat-v1` choice and fixed, bundle and hybrid controls at 375 px with no horizontal page overflow. Captures in `.local/astqa04-wizard-{fa,en}.png`. |
| API while changes were in progress | 322 passed, 9 failed in 31 files | `.local/astra_review_05.txt`. All 17 inventory files passed. A late invoice after `NOT_SENT` returned 404. Open records then broke suite cleanup and hold checks. This run started before the change to accept a closed `RELEASED` dispatch. |
| Routing and accounting after the last capacity query adjustment | 98/98 in four files | `.local/astra_review_07.txt`. Inventory connections, routing slice, capacity books and engine overflow. The query test measured 121 queries for one account and 122 for four. This reruns some earlier checks. |
| Affected API files on fresh databases after edits | 34/34 alone, then 78/78 together | `.local/astra_review_08.txt` and `.local/astra_review_10.txt`. The late-invoice case passed. The combined run includes engine overflow, bundle overflow and waiting holds with all cleanups. |
| Broader repeat on the final API changes | 152/152 in 10 files | `.local/astra_review_09.txt`. The same three files also passed alongside capacity books, overflow accounting, unpriced overflow, open split, write-ahead, single-seller identity and credential tests. |
| Connection list and landing page, reported by the web implementer | 36/36 | `render-all.test.tsx` and `home.test.tsx`, including both locales for the subscription paging regression. |

What changed since the earlier review:

- The independent-seller preset requires an approved agreement origin and explicit model
  mappings. The test creates a disabled connection, maps a model and verifies that an unrelated
  address is rejected. A portal password alone still supplies no inference access.
- A metered quota without a supplier profile now blocks activation. For a lost request the
  parked-hold list uses recorded exposure where available. The tests cover billing sweeping
  first, refusing premature cost entry and allowing a refund without losing the later invoice.
- An unexpected invoice on an eligible closed attempt can update the cap even without a rate
  at dispatch. This does not backfill old data or infer metered units.
- The planning editor reads the remaining current-rate pages and carries forward the scope,
  model fees and explicit rates. The subscription list queries each connection by provider ID
  and retains earlier pages. Commit `6608426` had already fixed the first-load stale read by
  cancelling pending reads on invalidation.
- The shared page reader preserves filters and abort signals across cursors and rejects a
  repeated cursor. The supply selectors and route cost display use this reader. Large catalogues
  can require several requests before all options or rates are available.
- A PowerShell 7 restore check confirmed that a previously absent synthetic URL remained
  absent in a child Node process after restoring the environment.

### Acceptance decision

**Approved for local demonstration with synthetic supply.** The integration lead also reported
successful type checking, lint, build and the following suites on the handoff tree: gateway 598,
billing 90, UI 21, contracts 6, web 281 in 25 files (including the final edits to planning
and pagination, verified in `.local/root-web-final.log`).
The ordinary local stack restarted via PowerShell 7 and its verification script passed all 16
checks with zero reported ledger, procurement, capacity or inventory discrepancies.
After the final pagination build the integration lead repeated the 16 checks and ran a headless
Chrome smoke test on the main demo in Persian at 375 px and English at 1440 px. The operator
selected `contracted-chat-v1`, saw exactly FIXED, BUNDLE and HYBRID enabled, and observed no
wizard overflow. Subscriptions, economics, admin models and the landing page opened without
JavaScript page errors or HTTP 5xx responses.

Results overlap and must not be summed. This review did not rerun every repository test in one
clean pass. It did not authorize deployment, verify any provider account or validate an invoice
against actual supplier records. Production acceptance remains open.
