# BUILD_STATE

Concise and current. Update after every integration milestone and before context compaction.
Phase 1 (MVP) is complete; its final state file and QA report are archived in
`docs/history/phase1/`. This file tracks Phase 2: the Supply Orchestrator
(`docs/SUPPLY_SPEC.md`) and commercial hardening (`docs/planning/phase2/S08`).

## Phase 3 (current) — GLM, DeepSeek, Qwen, Kimi supply

Requirements: `docs/PHASE3_SPEC.md` (owner's file, copied verbatim on 2026-12-24). Plan, decisions, ownership, gates and acceptance map: `docs/planning/phase3/T01-plan.md`. Contracts 0.3.0: `packages/contracts/src/supply-profiles.ts`.

- Phase 3 start: 2026-12-24T00:07:08Z. Hard deadline: 2026-12-25T00:07Z. Freeze: 2026-12-24T20:00Z.
- Baseline at the start: HEAD 1b9b75e, tree clean, stack up on 3000/4000/4500 with a fresh `muxai_dev`; gateway 413 and contracts 6 tests green (00:08Z).
- Rules added by the owner for Phase 3: public documentation research is allowed; no real supplier contact, no real credential, no paid call, no procurement, no deployment, no destructive database operation without explicit authorization; default live spend zero.
- Engineers are continued with SendMessage (same instances as Phase 2) unless a context is exhausted.

| Gate | Status | Evidence |
|---|---|---|
| T-G1 contracts and baseline | PASSED 00:13Z | contracts 0.3.0 typecheck (contracts, gateway, api) green; profile registry scaffold; plan T01 |
| T-G2 GLM bundle vertical slice | | |
| T-G3 four families and contracted path, wire tests | | |
| T-G4 console journeys fa and en | | |
| T-G5 full gate, regression, final acceptance | | |

STATUS 00:41Z — newest; supersedes the entries below where they differ.
HEAD 8384326. MIGRATION 20261224003850_phase3_supply_connections committed (ORION; schema of ORION, VEGA, TERRA, NOVA; all domain SQL re-applied verbatim as in earlier migrations). Proven by ASTRA: node .local/p2-upgrade.mjs astra_p3 + compare → 5 → 8 migrations, 55 tables, 828 rows, different [], typeChanges [], 162 legs total 55226631240. Two existing CHECKs re-created with every old condition kept (approved). NOT yet applied to muxai_dev: ASTRA applies it at integration.
Integration stack STOPPED at 00:42Z (scripts/stop.ps1; data services still running) to free memory for the engineers.
LUNA follow-up verified by ASTRA: web tests 181 passed, typecheck clean (uncommitted, waits for ORION's DTO commit). ATLAS: documents brought to D-P3-6/16; wizard journeys (tests/e2e/specs/supply/connections.spec.ts) and seed connection WRITTEN, NOT RUN — wait for ORION's routes.
Decision: a connection on a SYNTHETIC profile takes its address from SYNTHETIC_SUPPLIER_URL on the server (no operator field).
ASTRA read NOVA's contracted adapter and GLM profile: ten GLM model IDs match Z.ai's page (read by ASTRA); three questions sent (demo mode never calls a vendor host; VERIFICATION_PENDING is not "down"; where approvedOrigins is enforced).
RUNNING: NOVA (T-G2 path), ORION (routes, overageFacts, D-P3-16), VEGA (engine), TERRA (economics), LUNA (attest dialog). ATLAS and SOL idle.
ADDED 00:47Z: TERRA Wave 1 HANDED BACK (Opus 5.6 reported): bundle booked once as PURCHASE and expensed straight-line, overflow cost posted once at settlement, unknown split parked as OVERAGE_SPLIT_UNKNOWN, three-way reconciliation and exposure routes, A8 vector. Re-run by ASTRA: pnpm --filter @muxai/billing test → 90 passed (money guard included); test/supply/economics/bundle-overflow.test.ts on a database built from the real migrations → 27 passed. NOT yet verified: billing against VEGA's real engine (TERRA used a double); nothing calls SUPPLY_BALANCE_PORT.record yet (VEGA's sync). Decided: resolveOverflow also accepts an engine-side KNOWN row as an audited correction; one function for the worst-case overflow cost (billing's). LUNA attest dialog handed back (LUNA reports 182 web tests; not re-run by ASTRA yet), now on exposure and three-way screens. TERRA idle. All of it UNCOMMITTED (shared http/supply.ts waits for ORION).
ADDED 00:56Z: HEAD 1adaa4a. NOVA Wave 1 HANDED BACK (Opus 5.6 reported) and VERIFIED by ASTRA: gateway typecheck clean, 31 files 540 passed; apps/api/test/supply/routing/contracted.test.ts 7 passed on a database from the real migrations (GLM bundle slice on ATLAS's fixture, with real inventory, capacity engine, billing and router). COMMITTED: gateway package 6dc09c6 (NOVA + SOL), live smoke command 1adaa4a (ATLAS; 30 tests, pnpm smoke:live refuses with exit 2). Contracts 0.3.5 b159568 (CapacityReserveResult.overflowHeldCost, check status ACCOUNT_RESTRICTED). GATE T-G2: PASSED IN PART — open: the bundle in the slice is a FIXED 365-day window standing in for VEGA's non-renewing window; the connection row is written directly, not through ORION's routes; hybrid overflow ran only against a fake engine. NOVA found and closed a real gap: in demo mode a connection on an official profile would have called the vendor host; now refused before capacity is reserved and again in the adapter (tests in gateway and API). Decisions: operations.test.ts expects the 14 kinds offered under Providers and asserts contracted_supplier is not (product change, to be listed in the QA report); the slice.test.ts query budget (126 > 122) is NOT raised — ORION and VEGA fold their reads; a HYBRID account whose metered rate breaks the margin is refused whole. API typecheck by ASTRA: 2 errors, both in VEGA's in-flight files. API-side files of NOVA, ORION, VEGA, TERRA and the web are still UNCOMMITTED.
RUNNING at 00:56Z (six): NOVA Wave 2 (distribution: strategy, weights, reserve thresholds, 100-request preview, predicted vs observed, pause and draining, balance read under Providers), ORION (routes, overageFacts, D-P3-16, bundle not renewable, query budget), VEGA (engine, routes, sync), TERRA (three follow-ups), ATLAS (matrix rows of GLM and fixture), LUNA (labels). SOL idle.
ADDED 01:02Z: TERRA follow-ups HANDED BACK (bound on a stated supplier cost with 409 SUPPLIER_COST_ABOVE_BOUND and explicit confirmAboveBound; HYBRID margin list at the dearer rate; every new bundle raises supply.rates_after_term) — ASTRA re-ran bundle-overflow.test.ts: 35 passed. SOL Studio-on-contracted-capacity test (apps/api/test/studio/contracted-supply.test.ts) — ASTRA re-ran: 5 passed (Studio permitted, API-only, Studio-only, customer scope, no seller key or address in any workspace-visible output). NOVA published Wave 2 DTOs (preview-distribution, pool shares, drain, margin explanation, account reserves, supplier-balance read); endpoints not built yet. Decision: pool member weight 0 = standby in every strategy; ORION relaxes the CHECK in a SECOND additive migration. ATLAS docs committed f918092. PROCESS SLIP by ASTRA at about 00:59Z: seven engineers ran at once for a few seconds (limit six); LUNA was stopped 4 s after its start and resumed at 01:02Z when TERRA finished. RUNNING at 01:02Z (six): NOVA (Wave 2 endpoints), ORION (routes, second migration), VEGA (engine), ATLAS (smoke through the gateway adapter), LUNA (distribution screens, cost-bound dialogs), SOL (Studio model list for API-only capacity). TERRA idle, waits for VEGA's engine.
ADDED 01:12Z: HEAD b81ada7. ORION HANDED BACK (Opus 5.6 reported): connection routes answer (GET profiles; GET/POST connections; GET/PATCH connections/:id; PUT connections/:id/models; POST connections/:id/enabled; GET accounts/:id/service), agreement additions, fixture address from SYNTHETIC_SUPPLIER_URL, portal-login-only stores no secret (DB trigger), D-P3-16 attestation, activation gate asks overageControlGaps (no answer = refusal), overageFacts, bundles never renew (BUNDLE_DOES_NOT_RENEW), weight 0 = standby, balance recorded on refresh-quota. VERIFIED by ASTRA: test/supply/inventory 17 files 123 passed on a migrated database; SECOND MIGRATION 20261224010518_phase3_standby_and_overflow_corrections proven (5 -> 9 migrations, 55 tables, 828 rows, different [], typeChanges [], 162 legs total 55226631240; domain SQL carried verbatim) and COMMITTED b81ada7. Contracts 0.3.6 (listModels with a surface, ListedModel.unavailable) 6c88fda and 0.3.7 (SupplyConnectionPort.checkConnection) c33c1b0. ATLAS live smoke through the gateway adapter committed 5b24e0f (46 tests by ASTRA's run; command refuses, exit 2). LUNA distribution screens: web typecheck clean, 195 passed by ASTRA's run (SOL reports 196 after one more test; not re-run). OPEN: adversarial/second-factor.test.ts RED (six unclassified routes; VEGA has the table); API typecheck 1 error in NOVA's in-flight slice.test.ts; ORION's activation tests use a fake gate; nothing of the console seen in a browser yet. Neither migration applied to muxai_dev yet. API-side files of ORION, NOVA, VEGA, TERRA, SOL's test and the whole web are UNCOMMITTED until VEGA's engine is in and the API typecheck is green.
RUNNING at 01:12Z (five): NOVA (Wave 2 endpoints: drain, balance; weight 0; slice through ORION's routes), VEGA (engine, route classes, sync), ATLAS (first run of the seed and the wizard journeys on its own ports), SOL (Studio disabled-model state), LUNA (new actions and refusal texts). ORION and TERRA idle.
ADDED 01:35Z: VEGA ENGINE (step 1) HANDED BACK and VERIFIED by ASTRA on a database from the migrations: API typecheck clean; test/supply/capacity 17 files 226 passed; adversarial/second-factor + routing/slice + routing/contracted 3 files 47 passed (second-factor is GREEN again; query budget 122 holds). VEGA's schema is final. VEGA admitted an injected defect in the shared file while testing its tests (the earlier typecheck error); told not to repeat. ORION aligned its gate selection with VEGA's (a valid FIXED account on a HARD_STOP profile had been refused activation — real defect, fixed; inventory 125 passed and second-factor 15 passed by ORION's run, not re-run). TERRA on the REAL engine: test/supply/economics/engine-overflow.test.ts 10 passed by ASTRA's run (NONE; KNOWN posted once; UNKNOWN resolved in one transaction; above the bound only with confirmation; one correction of a KNOWN row); billing 90 passed; TERRA also fixed a defect of its own (a stated cost was given whole to the serving attempt and zero to another open one). SOL: Studio shows models it cannot serve as disabled with a reason (listModels with surface); contracted-supply.test.ts 6 passed by ASTRA's run. Web by ASTRA's run at 01:35Z: typecheck clean, 23 files 213 passed. ATLAS first browser run of the wizard journeys: 10 passed, 2 failed (one layout defect at 375 px, LUNA fixed it; rerun in progress). OPEN: NOVA's hybrid slice test failed once on a fresh database (overage.usage null where KNOWN expected) — cause not found yet, sent to NOVA; SOL saw test/studio/media.test.ts fail about 3 of 14 runs under load — to be watched in the gate, which runs alone; VEGA's operator routes (confirmations, caps, thresholds), sync and remaining spec cases; T-G2 still PASSED IN PART until NOVA switches the slice to the non-renewing bundle and real overflow.
RUNNING at 01:35Z (four): NOVA, VEGA, LUNA (OVERFLOW_NOT_OPEN texts), ATLAS (journey rerun). ORION, TERRA, SOL idle.
ADDED 01:46Z: HEAD d2026cc. Contracts 0.3.8 (QuotaWindowView.overflowMetered, NOVA's request) — the API typecheck is RED until VEGA sets the field in capacity/quota-state.ts. HANDED BACK, NOT yet verified in full: NOVA Wave 2 (account reserves, 100-request preview without dispatch, pool shares, drain, weight 0 standby, supplier-balance read under Providers, listModels by surface; NOVA claims routing 175 and test/gateway 171 passed and the three T-G2 limits closed except three rows its slice still writes to the database). ASTRA's runs: gateway typecheck clean, 32 files 562 passed; API typecheck clean at 01:37Z (before 0.3.8); test/supply/routing 165 passed, 10 skipped, contracted.test.ts failed while setting up. CAUSE of that failure and of two earlier mass failures (25 and 110) in ASTRA's runs: engineers were editing shared files during the run — ATLAS the synthetic fixture, ORION the inventory (its new rule answers POST accounts/:id/routing with 409 SUPPLY_ACTION_REFUSED, reason REFERENCE_MISSING). Those runs are DISCOUNTED; every suite is re-run on a quiet tree before T-G2 is closed. VEGA step 2 handed back (operator routes: bundles through the quota-definition routes, seller-stop and seller-balance confirmations with second factor, withdraw open, overflow caps, balance thresholds; activation through ORION's real routes; VEGA reports capacity 240 passed) — not re-run by ASTRA yet. ATLAS: journey rerun 8 passed, 4 failed, all four from ONE missing message key supply-connections.exposure.reading (fa and en, service-panel.tsx) — sent to LUNA with a demand for a render test that fails on any missing key; the 375 px defect is confirmed fixed; fixture fault policyRestriction added (account state restricted, chat and usage 403 policy_restricted; 35 fixture tests by ATLAS's run). LUNA label pass: 227 web tests by LUNA's run, not re-run. NEW RULE in flight (ORION, NOVA's request): on a profile with keysShareAccountQuota routing cannot be enabled before supplierAccountReference is recorded (REFERENCE_MISSING), so several keys of one seller account are never counted as more capacity.
RUNNING at 01:46Z (four): ORION (REFERENCE_MISSING rule, full inventory re-run), VEGA (0.3.8 field first; step 3 usage and balance synchronization; step 4 remaining spec cases; then the attack round on all Phase 3 work), LUNA (missing key, strict render test, VEGA's new codes, seller account reference in the wizard), NOVA (reference in its tests, overflowMetered in the preview, ACCOUNT_RESTRICTED on the fixture fault, slice on HTTP only; contracted.test.ts five times on new databases). TERRA, SOL, ATLAS idle. T-G2 stays PASSED IN PART. Next (ASTRA): on a quiet tree re-run API typecheck, routing, gateway, capacity, inventory, economics, billing, adversarial, studio, web; then commit per owner; then apply both migrations to muxai_dev and start the stack for the browser pass.
ADDED 01:55Z: HANDED BACK since 01:46Z — ORION (REFERENCE_MISSING rule: one live account per supplier and reference, refusal also at the move to ACTIVE and in the bulk action; inventory 126 passed by ORION's run, not re-run); LUNA twice (missing key added; new test/render-all.test.tsx fails on any missing message; VEGA's codes; reference texts; Service tab now says whose figure the last synchronization was and where the remaining prepaid figure comes from); SOL (analytics fixture and quota table carry lastSyncSource); ATLAS (docs/RUNBOOK.fa.md, read by ASTRA, control names still to be checked in the browser; three journeys in tests/e2e/specs/supply/journeys.spec.ts WRITTEN, NEVER RUN); VEGA steps 3 and 4 (usage differences with supply.usage_difference, job supply.balance-sync every 600 s through JobRegistry, supply.balance_low once per crossing, last-sync source per window, 0.3.8 field filled; capacity 251 passed by VEGA's run on a --push database, not re-run). VERIFIED by ASTRA at 01:51Z: web typecheck clean, 24 files 238 passed; contracts typecheck clean. ASTRA added REFERENCE_MISSING to INVENTORY_REFUSAL_CODES (uncommitted with the rest of http/supply.ts). ASTRA read VEGA's overage-gate.ts and overflow.ts and ORION's connection-check.ts, overage-control.service.ts and the reference rule: no defect found. DECISION: a seller report never lowers the count of a non-renewing bundle; only an operator's dated confirmation does (VEGA's proposal, accepted).
RUNNING at 01:55Z (four): NOVA (slice on HTTP only, reference in tests, adapter refuses a non-free account query by construction), VEGA (ATTACK ROUND a–h on all Phase 3 work; single files only until ASTRA's verification is done), ORION (account lastSyncAt must include background synchronization; stale comment), ATLAS (QUOTA_MANAGEMENT, matrix and integration document refresh, runbook step 5; no server, no browser). LUNA, SOL, TERRA idle. Still UNCOMMITTED: the API side of ORION, NOVA, VEGA, TERRA, SOL, the whole web, ATLAS's journeys, seed and runbook.
ADDED 02:40Z: HEAD 29e7291. ATTACK ROUND (VEGA, tests only) parts 1 and 2. FOUND and FIXED, verified by ASTRA where stated: (c) one seller account counted twice — the same reference in another spelling (case, invisible characters, full-width), under a second supplier record, a former reference of a live account, and a contracted_supplier provider row without its connection record going around the seller-stop gate; in three of them the fixture billed 480 tokens on top of a bundle. ASTRA's decision: all four REFUSE, no confirmation path; references compared in a normalized form (NFKC, invisible characters removed, case folded) and stored as entered; uniqueness per MuxAI supplier AND per profile seller; a former reference of a live account stays taken; CONNECTION_NOT_RECORDED everywhere and facts that never pass the gate. ORION fixed them without a migration. ASTRA's run at 02:30Z on a fresh database: test/supply/inventory + adversarial/one-seller-account.test.ts → 18 files, 146 passed. Two existing tests changed for decision 3 (identity.test.ts: REFERENCE_TAKEN where ENFORCEMENT_HOLD was expected, both 409, read by ASTRA, stricter; single-connection.test.ts archives before a former reference is taken over) — TO BE LISTED in the QA report. (b) two defects of VEGA's own in markDispatched (a confirmation that ran out, or a seller report of money, between hold and call did not stop that request) fixed by VEGA. (a) money twice or not at all: nothing found. (f) second factor and odd bodies: nothing found. (d)/(e) FOUR findings, all accepted as defects: 1 a key can be an ordinary provider key and a supply key at once (Providers first, or both at the same moment) → Contracts 0.3.9 (29e7291): ProviderCredentialPort.credentialInProviders (NOVA) and a lock on the secret inside credentialInInventory that the inventory also takes (ORION, done; refusal CREDENTIAL_OF_PROVIDER); 2 an interactive-plan key (sk-kimi-, sk-sp-) accepted by a generic provider at the vendor's address → NOVA; 3 a provider can be created and enabled at an INTERACTIVE_ONLY address (GLM Coding Plan, Kimi Code, Token Plan) → NOVA, code INTERACTIVE_PLAN_ADDRESS; 4 approvedOrigins accepted loopback, private and metadata addresses → rule, ORION done (ADDRESS_NOT_ALLOWED). OPEN until NOVA's part: four tests of adversarial/supply-keys.test.ts are RED; the running application stores NO supply credential (503) until PROVIDER_CREDENTIAL_PORT is registered — do NOT seed muxai_dev before that; apps/api/test/identity/helpers.ts carries a temporary stand-in (standInForProviderCredentials) that MUST be removed when NOVA's port is in. Other hand-backs: SOL rebuilt test/studio/contracted-supply.test.ts on the operator routes (6 passed three times by SOL's run); ORION's account lastSyncAt now includes background quota reports; LUNA texts for REFERENCE_MISSING, CONNECTION_NOT_RECORDED, the wider REFERENCE_TAKEN, CREDENTIAL_OF_PROVIDER, ADDRESS_NOT_ALLOWED on the agreement form (ActionDialog now marks the field a refusal names) — 242 web tests by LUNA's run, last ASTRA run 238. ATLAS: QUOTA_MANAGEMENT, SUPPLIER_INTEGRATION, PROVIDER_MATRIX and the runbook brought to the tree. NOT DONE: lastSyncs batch port (ORION's proposal) — deferred, the list reads the capacity view per account. KNOWN LIMITS so far: look-alike letters of another script count as another reference; a false reference rests on the operator's word; a second key of a seller account entered under Providers is not recognizable unless the inventory knows it; an account moved to a connection of another seller forgets its earlier seller.
RUNNING at 02:40Z (two): NOVA (Wave 2 hand-back still owed since 01:43Z; then the port and findings 2 and 3), VEGA (attack g and h; how late a stop can still let one request out). ORION, TERRA, SOL, LUNA, ATLAS idle. T-G2 stays PASSED IN PART. Everything except contracts and BUILD_STATE is still UNCOMMITTED; ASTRA commits per owner as soon as NOVA hands back and the API typecheck is clean, with the verification state said in each message.
STATUS 00:37Z (P3 H0:30).
HEAD 4a55986. Contracts 0.3.4 (VEGA's proposal, accepted in full): AccountOverageFacts, CapacityScopes.overage (required), SupplyDirectoryPort.overageFacts (ORION), SupplyCapacityPort.overageControlGaps and resolveOverflow (VEGA), CapacityReserveInput.overflow, reasons overage_uncontrolled and overflow_cap, QuotaWindowView.renews, SupplyConnectionPort.fetchBalance (NOVA), events supply.usage_difference and supply.balance_low.
DECISIONS: D-P3-6 AMENDED after VEGA's review — bundle-only needs the SELLER to stop (profile HARD_STOP, or a dated operator confirmation of the seller's stop setting, or of zero cash balance with no auto-recharge and no credit line; confirmations expire, default 24 h, max 7 days; the gate runs at activation and in every reservation; a positive balance is hybrid in fact). D-P3-16 NEW — where a seller has no free check an operator's attestation (second factor, reason, evidence reference) never shows as verified; the check stays VERIFICATION_PENDING.
HANDED BACK since 00:27Z: VEGA early hand-back (schema in supply-capacity.prisma ready for the migration, A6 group-cap test, the verdict behind the amended D-P3-6; its figures 189/189 capacity tests are VEGA's claim, not re-run by ASTRA). LUNA wizard and Service tab (uncommitted): ASTRA re-ran — web typecheck clean, 178 passed, 2 failed (labels for the two new rejection reasons, caused by 0.3.4; sent back). ATLAS docs/PROVIDER_MATRIX.md and docs/SUPPLIER_INTEGRATION.md (uncommitted; GLM and contracted-fixture rows pending NOVA).
RUNNING (six): NOVA (GLM bundle path against the fixture = T-G2, plus 0.3.4 items), ORION (items 3–7, overageFacts, D-P3-16, route registration; NO migration until ASTRA says), VEGA (engine: bundle, gate, overflow caps, resolveOverflow; then routes, sync, spec cases), TERRA (economics; owes a one-line note when its schema is final), LUNA (labels, gaps, attestation text), ATLAS (documents to the two decisions, then wizard journeys and seed, written-not-run until the routes exist). SOL idle.
The API typecheck is red until VEGA, ORION and NOVA implement 0.3.4 and the client is regenerated after the migration.
Models reported in Phase 3 so far: ATLAS and SOL and LUNA Sonnet 5.6; ORION and VEGA Opus 5.6; NOVA and TERRA not yet reported in this phase. No substitution seen.
Next (ASTRA): TERRA's schema note → ORION creates the one migration; read NOVA's adapter and registry code; commit per owner; T-G2.
STATUS 00:27Z.
HEAD 241020d. Contracts 0.3.3 (0.3.1 overflow split from TERRA; 0.3.2 agreement facts; 0.3.3 refusedKeyPrefixes and D-P3-15). Decisions D-P3-12 to 15 in T01 §7.
HANDED BACK and verified by ASTRA: ATLAS Wave 1 (fixture contracted mode, 34 tests, committed 3a6cf83; live smoke command 30 tests and `pnpm smoke:live` refuses with exit 2 — UNCOMMITTED until NOVA's registry is committed, because it imports `supplierProfiles`). SOL Wave 1 (profiles deepseek-api, moonshot-api, kimi-code, alibaba-model-studio-api, alibaba-token-plan, alibaba-coding-plan; balance parsers; 45 tests; gateway suite 457 passed, 1 failed = NOVA's matrix placeholder) — UNCOMMITTED, follow-up running (free account queries, prefixes as profile data). ORION first hand-back (credentialInInventory; all Phase 3 DTOs and route shapes in http/supply.ts; routes not registered yet) — UNCOMMITTED.
RUNNING (six): NOVA (adapter, registry, GLM, wiring; has SOL's proposals and ORION's two requests), ORION (items 3–7, schema first; NO migration until ASTRA says), VEGA (bundle, gate, overflow, sync; owes the name of the overage-gap port method and four route classes), TERRA, SOL (short follow-up), LUNA (wizard and account panel against the DTOs). ATLAS idle: Wave 2 (seed, journeys, PROVIDER_MATRIX, SUPPLIER_INTEGRATION, RUNBOOK.fa, smoke through the gateway adapter) waits for the connection service and the adapter.
The API typecheck is red until VEGA implements SupplyCapacityPort.overflow and ORION's services match the DTOs.
Next (ASTRA): publish VEGA's gate method in the contract; when VEGA, TERRA, ORION have reported their schema → ORION creates the one migration; read NOVA's adapter; commit per owner; T-G2.
STATUS 00:18Z (P3 H0:11).
Wave 1 RUNNING since 00:15Z, six engineers continued with SendMessage: NOVA a0ae42d4aa5358183 (registry, contracted adapter, GLM, wiring), ORION a6db7d4c2fb2ca010 (credentialInInventory, DTOs first, agreement additions, pending technical access, activation gate, the one migration), VEGA a209f425a8db23d06 (bundle on the quota engine, overage gate, capped overflow, sync, group cap 120), TERRA a834325522ca6c3fc (bundle and overflow accounting, three-way reconciliation, exposure, $120/$230 vector), SOL a58759d165d7394e9 (DeepSeek, Qwen, Kimi profiles and parsers), ATLAS a237a86d734fe6009 (contracted mode of the fixture, live smoke command). LUNA a6c0fe1a4548b597c waits for ORION's DTO hand-back.
HEAD c40f6ee. The API typecheck is RED on purpose until ORION implements SupplyDirectoryPort.credentialInInventory.
Facts read by ASTRA from vendor pages on 2026-12-24 (sent to NOVA, VEGA, SOL): Z.ai general API https://api.z.ai/api/paas/v4, bearer key; API usage bundle is used first and then calls are billed pay-as-you-go automatically, no documented switch, no usage or balance endpoint; error body {error:{code,message}} with most refusals as HTTP 429 (1113 = insufficient balance or no resource package). DeepSeek GET /user/balance returns string amounts per currency (CNY, USD). Kimi GET https://api.moonshot.ai/v1/users/me/balance returns JSON numbers in USD. Qwen keys are region-bound; a key of another region answers 401 invalid_api_key; Token Plan keys start with sk-sp- and are interactive-only. Kimi Code is interactive-only; its page gives no endpoint or key format.
Design direction given to VEGA: exposure to automatic overage of a Z.ai bundle account is bounded by the seller-side cash balance (operator-confirmed, since no endpoint exists); zero and fresh = the seller's own refusal is the hard stop.
Next (ASTRA): on ORION's DTO hand-back start LUNA (wizard, account panel, distribution preview); on VEGA / TERRA contract proposals publish contracts 0.3.1; tell ORION to create the migration when the schema owners have reported; read NOVA's adapter code myself; gate T-G2 (GLM bundle slice against the fixture).
STATUS 00:13Z (P3 H0:06): Wave 0 done by ASTRA. Launching Wave 1: NOVA, ORION, VEGA, TERRA (opus), SOL, ATLAS (sonnet). LUNA (sonnet) starts when ORION's DTOs exist and a slot is free.

---

Everything below is the Phase 2 record (finished 2026-12-23T23:30Z).
## Clock (Phase 2)

- Phase 2 start: 2026-12-23T08:40:44Z (12:10 Asia/Tehran)
- Hard deadline (start + 24h): 2026-12-24T08:40Z
- Feature freeze (start + 20h): 2026-12-24T04:40Z
- Finished: 2026-12-23T23:30Z (H14:50), before the freeze. Final acceptance given; see the gate table.

## Runtime verification (Phase 2)

- Main session model: Fable 5.2 (claude-fable-5-2), from the session runtime information
- Opus probes: orion with model=opus reported "Opus 5.6, claude-opus-5-6"; vega with model=opus
  reported "Opus 5.6, claude-opus-5-6"
- Sonnet probe: luna with model=sonnet reported "Sonnet 5.6, claude-sonnet-5-6"
- `CLAUDE_CODE_SUBAGENT_MODEL` unset: yes; `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` unset: yes
- Model fallbacks or substitutions observed: none
- Fresh engineer instances are used for Phase 2 (decision): the owner changed every agent
  definition for Phase 2 and the Phase 1 instances run under the old ones; no Phase 1 instance
  was reachable at 08:43Z. Each engineer resumes from `docs/agent-logs/<NAME>.md`.

## Environment

- Windows 11 Enterprise 10.0.26300; Git Bash for tooling, PowerShell 5.1; Node 24.16.0, pnpm 12.25.1,
  git 2.55.0; .NET runtimes 8 and 10; Python 3.14. No Docker, WSL, system PostgreSQL or Redis.
- Data services are project-local: PostgreSQL 18.7 (embedded-postgres binaries, 127.0.0.1:54320,
  `.data/`) and Microsoft Garnet 2.2.14 (127.0.0.1:63790). They were found stopped at 08:43Z and
  were started with `pnpm services:start`. The binaries contain no `pg_dump` / `pg_restore`.
- i7-13620H, 16 threads, 15.6 GB RAM, little of it free: at most six engineers at once, one heavy
  suite at a time, gate runs only while API engineers are idle.
- Ports: web 3000 / api 4000 / synthetic supplier 4500 (ASTRA's integration runs); engineers'
  ranges in `CLAUDE.md` (VEGA 4150–4159).
- Stack versions: unchanged from Phase 1 (`docs/history/phase1/BUILD_STATE.md`).

## Phase 2 gates

| Gate | Target | Status | Evidence |
|------|--------|--------|----------|
| S-G1 contracts and scaffold green | H1:30 | PASSED at H0:20 (09:01Z) | contracts 0.2.0 (`supply.ts`, `http/supply.ts`), four area modules, four schema files; typecheck, lint, prisma validate, tests (same counts as the baseline), build all green: `.local/gates/s-g1/summary.txt` |
| S-G2 vertical slice, Tests 4 5 6 | H6 | PASSED; closed at H7:00 (15:41Z) with a fully green run (api 1628 passed, 0 failed; `.local/gates/s-g2b/`) | Gate run 13:48–14:10Z: all green except api Test 12 (30 s stall, 1574 passed / 1 failed; with TERRA). Stack on the in-place upgraded muxai_dev, verify 16/16, slice over HTTP 16/16 (`node .local/p2-slice.mjs`), reconciliations 0. `.local/gates/s-g2/` |
| S-G3 Tests 1–15, Supply UI | H12 | PASSED at H11:34 (20:14Z) | Gate `s-g3b` fully green (api 1786 passed, 0 failed). ASTRA's own checks: Tests 1–12, 14, 15 on the real stack (15:43–16:03Z), Test 13 by the seven chaos scenarios (19:43–20:06Z, each 8/8 probes), Test 16 (suite counts above the Wave 0 floor, Phase 1 browser suite 59/3/0 on a fresh database, no test file deleted). Supply UI walked in the browser in en and fa (15:58–16:03Z, 16:30Z, 19:38–19:43Z). `docs/SUPPLY_QA_REPORT.md` §3–§5 |
| S-G4 H1 and H2 verified, hardening statuses | H17 | PASSED at H13:16 (21:57Z) | Every item H1–H18 has a status with evidence in `docs/COMMERCIAL_READINESS.md` §3: H1–H13 verified locally (H1 on the real stack and again after a kill; H2 by the automated rebinding test and code reading; H3 in the browser, attacked by VEGA at 21:00Z, D33–D35 fixed; H10 rehearsal and H11 chaos by ASTRA, soak 25,880 requests by ATLAS with the report read by ASTRA), H14–H16 and H18 blocked by what the machine or the owner must provide, H17 implemented but unverified. RC gate Performance measured (six runs) |
| S-G5 feature freeze, Test 16, upgrade, performance, chaos | H20 | PASSED at H14:50 (23:30Z) | Freeze: no code after 8b1feb0 (committed 22:11Z). Test 16 on the final code: gate `final-3` api 1865 passed, 2 skipped, 0 failed; Phase 1 browser suite from a `git archive` copy 59/3/0; no Phase 1 test file missing. Upgrade repeated on the final commit: 828 rows in 55 tables, none different. Performance measured on cd9d8a1 (later commits touch console routes only). Chaos (7 scenarios) and the H10 rehearsal repeated on the final code 22:52–23:15Z, 8 of 8 each. QA §3 |
| Final acceptance by ASTRA | H24 | ACCEPTED at H14:50 (23:30Z) as a release candidate for local demonstration, not for commercial use | Archive start verify 16/16; own acceptance checks on the final build 96 passed, 0 failed, reconciliations 0/0/0/0; Supply browser suite 52/52 (ATLAS, log read); all six changed edit forms seen in a browser. Blocked or unverified: H14–H18 (`docs/COMMERCIAL_READINESS.md`) |

## Regression baseline (Phase 1 tree, commit d07556f, tag `phase1-final`)

Recorded by ASTRA at 08:45–08:55Z on the untouched tree (`.local/p2-baseline/`): typecheck exit 0;
lint exit 0; tests contracts 6, ui 13, billing 47, gateway 216, web 43, api 729 passed + 1 skipped;
build ok; `start.ps1` + `verify.ps1` 11 passed / 0 failed / 0 skipped; Playwright 59 passed, 3
skipped by design, 0 failed. Identical to the Phase 1 final counts. This is the floor for Test 16.

## Upgrade fixture

`pg_dump` does not exist here, so the Phase 1 fixture is:
- `muxai_phase1_baseline`: a frozen copy of the seeded Phase 1 `muxai_dev` (five migrations,
  55 tables, 833 rows), made with `CREATE DATABASE … TEMPLATE` at 08:44Z before anything else
  touched the database. Never connect an application to it. Clone it for each proof:
  `CREATE DATABASE muxai_test_upgrade_<n> TEMPLATE muxai_phase1_baseline`.
- `.local/phase1-baseline.dump`: every row of every table as JSON text plus the snapshot
  (`.local/phase1-baseline.snapshot.json`: row counts, content hashes of the money tables, every
  wallet balance, ledger leg count 162 and sum 55,226,631,240 nUSD).
- `node .local/phase1-dump.mjs snapshot <db>` prints the same snapshot for any database.

## Active agents (Phase 2 instances)

| Name | Agent ID | Current task | Status |
|------|----------|--------------|--------|
| ORION (opus, Opus 5.6) | a6db7d4c2fb2ca010 | Committed 3b7b09f: credential identity (D6–D8), D2 (also quota-group parent change), D3 shared secret rule, D5 API keys, margin notification key; both migrations committed and proven (ASTRA re-ran inventory 76, identity 292). Asks for `limitsInForce` on the capacity port (VEGA to propose). Idle | idle since 12:20Z |
| VEGA (opus, Opus 5.6) | a209f425a8db23d06 | Wave 2 + adversarial suite committed f1b568e (ASTRA re-ran capacity 159; adversarial 62 passed + 4 red-on-purpose defect reproductions D1, D2 x2, D3). Now round 2: second-factor coverage over the whole route table, limit evasion, one-request-one-figure invariant, stale-selection safety with two processes, idempotency attacks | running since 11:17Z |
| NOVA (opus, Opus 5.6) | a0ae42d4aa5358183 | Handed back 12:25Z, tree quiet, UNCOMMITTED until ASTRA's full run: per-attempt dispatch mark (D10), P2-5 one usage figure, D1, D3, D4 on provider money routes, QUOTA_EXHAUSTED left to the engine, preview default model (E1), catalog cache validated by a stamp query per request (no TTL), permanent query budget test (122 per served capacity request; was 126/144). NOVA's own counts: gateway 409, test/gateway 159, supply/routing 138, limits 22, economics 66, capacity 169. Open: cut-stream figure (decision with VEGA) | idle since 12:25Z |
| TERRA (opus, Opus 5.6) | a834325522ca6c3fc | Committed 5ec2ec8: D3, D4, D5 (and second factor on every route that changes what is owed or priced — confirmed by ASTRA), P2-5 cross-check, batched cost read, null costs, reliability in the plan, undispatched-hold sweep test (ASTRA re-ran billing 78, test/billing 250, supply/economics 66). Tree quiet. Idle | idle since 11:50Z |
| ATLAS (sonnet, Sonnet 5.6) | a237a86d734fe6009 | Committed f0d3afb. Docs upkeep handed back 11:36Z (api-reference idempotency, QUOTA_MANAGEMENT, operations, SUPPLY_ARCHITECTURE, chaos README, compose/CI) — UNCOMMITTED until the code it describes is committed (NOVA, ORION). Scenario (c), 30-minute soak, recorded perf, H10 wait for a quiet tree | idle since 11:36Z |
| LUNA (sonnet, Sonnet 5.6) | a6c0fe1a4548b597c | Committed a2508cd (batch 3: E2 layout, preview model, renewal names, plan reliability, refusal sentences, import step-up; ASTRA re-ran web 92). Waiting: ORION's final credential refusal codes; real-API pass on ASTRA's signal | idle since 11:45Z |
| SOL (sonnet, Sonnet 5.6) | a58759d165d7394e9 | Committed a5cebd3, 6eaa23c, 2d34964 (ASTRA re-ran web 91). Idle | idle since 11:15Z |

STATUS 13:05Z (H4:25) — supersedes the paragraph below and the task column above where they differ.
Committed since 77a3af8: 768db23 NOVA (D10 per-attempt dispatch mark, D1, P2-5, catalog stamp cache, D4 provider routes, E1), 1e86111 ATLAS (inventory reconciliation check, ops, docs), 2bc9a98 contracts 0.2.7.
First full gate-script run `full-1` (12:28–12:56Z, HEAD 3b7b09f + uncommitted tree, TERRA/VEGA/ORION editing during it): typecheck, lint, prisma validate, build exit 0; packages all green (gateway 409, billing 78, web 96, synthetic supplier 22, ui 13, contracts 6); api 1488 passed, 41 failed, 21 skipped in 19 files — every failed file is in test/billing, test/supply/economics, test/supply/inventory, test/supply/capacity or test/supply/adversarial; test/gateway, test/supply/routing, test/limits, test/studio, test/ops, test/identity, test/isolation had no failure. Most failures were edits in flight (TERRA's plan pipe refusing model IDs: 16 in subscriptions.test.ts etc.).
Re-run 12:58Z on TERRA's final tree (test/billing + test/supply/economics + test/supply/inventory, one fresh database): 404 passed, 5 failed. REAL: global billing settings leak between test files — Phase 1 `minimum-and-discounts.test.ts` (3 cases, minimum 0.599952004 instead of 0.5) fails after a Phase 2 suite that changes the margin, and `economics/margin.test.ts:179` failed in both runs. Sent to TERRA 13:02Z (restore settings in the writer; no Phase 1 expectation may change). The fifth (inventory/second-factor) is ORION mid-edit.
Decision 12:40Z (D11, contract 0.2.7): broken-off stream — supplier ended it after content = capacity books the gateway's count; customer left or gateway timeout = usage null = whole hold as ESTIMATED upper bound; the customer pays only for what was delivered. VEGA's engine side is in the tree; NOVA changes router.ts (running). The per-agreement fact "stops when the connection closes" is NOT built (goes to COMMERCIAL_READINESS as a known strictness: aborted streams book max_tokens).
Decision 13:00Z (second factor): VEGA's six capacity guards stand (quota definition create/edit/archive, manual confirmation, reservation resolve, lifting a hold); ORION adds account transition to ACTIVE, single and bulk (running); deleting an account credential, placing a hold, suspending, pools, routing policies and rate limits stay unguarded.
Finding 13:00Z (ASTRA, code reading): `markDispatched` refuses only SUSPENDED/DISABLED/ARCHIVED; EXPIRED, MAINTENANCE and the pending states could still leave between selection and dispatch. VEGA makes it a positive list (running).
Deferred until after S-G2: `limitsInForce(scopes, {transaction})` on SupplyCapacityPort (VEGA's signature accepted); query-count reductions.
Running 13:05Z: NOVA (D11), ORION (transition guard, pipe: `*Models` fields and `model_<uuid>`), VEGA (markDispatched), TERRA (settings leak). Idle with work in the tree, verified by ASTRA but UNCOMMITTED until the backend they depend on is committed: LUNA (final batch + follow-ups) and SOL (capacityComparison block) — ASTRA 13:02Z: web 14 files 102 passed, typecheck and eslint clean. ATLAS idle, waits for the signal (scenario c, soak, performance, H10, e2e re-runs).
TERRA's D9 / refused-attempt / plan-pipe work and VEGA's round 2 are in the tree, UNCOMMITTED, not yet re-run green by ASTRA.

STATUS 23:31Z (H14:50) — PHASE 2 FINISHED. Newest; supersedes the entries below where they differ.
No code changed after 8b1feb0; the commits after it are documents. Gates S-G1 to S-G5 passed, final acceptance given (table above, QA §3).
DONE since 22:54Z by ASTRA: chaos (seven scenarios) and the H10 rehearsal on the final code, 8 of 8 each (22:52–23:15Z); own acceptance checks on the real stack, 96 passed, 0 failed, verify 16/16, reconciliations 0/0/0/0 (23:16–23:24Z); browser: provider, model, route, supplier account and API key edit forms send only the changed field, Persian text of the waiting notification (23:24–23:28Z); `muxai_dev` rebuilt from nothing, verify 16/16 (23:28Z). ATLAS (Sonnet 5.6): Persian README in line with the English one, open-by-decision actions named in the guides (committed e79b7d5).
STATE LEFT FOR THE OWNER: stack UP on 127.0.0.1 — web 3000, API 4000, synthetic supplier 4500 — on a freshly seeded `muxai_dev`; data services running (PostgreSQL 54320, Garnet 63790). Demo accounts in `.local/demo-credentials.txt`. Stop with `scripts/stop.ps1 -Services`.
Models used in Phase 2, as each engineer reported: ORION, NOVA, TERRA, VEGA on Opus 5.6; LUNA, SOL, ATLAS on Sonnet 5.6; ASTRA on Fable 5.2. No substitution, no Haiku, no built-in agent.
Not done, by rule: no real supplier or AI provider was contacted and no paid request was made (no authorization was given).
Left in place, not deleted: `.local/archive-final` (the copy used for the archive start), `.local/atlas p2 copy`, `apps/api/dist-atlas`, `.data/atlas space test/` (all git-ignored); outside the repository, made by engineers and not removed by rule: `C:\Users\User\AppData\Local\Temp\tmp.PdUHn8r9bW` (TERRA), `C:\Users\User\AppData\Local\Temp\luna-real\` (LUNA).
Open for the owner: the decision on subscription keys entered as a metered or generic-kind provider (outside what the software can check; readiness §5); everything in readiness §7.

STATUS 22:54Z (H14:13) — superseded by 23:31Z above.
HEAD ce67674. Uncommitted: CLAUDE.md (second-factor rule, time-of-day rule, results docs in the read order), BUILD_STATE, QA report, readiness doc, ATLAS log; ATLAS is bringing README.fa.md in line (docs only).
DONE since 22:13Z, all by ASTRA unless said: full gate `final-3` on 8b1feb0 FULLY GREEN 22:11–22:38Z (api 1865 passed, 2 skipped, 0 failed; web 172; gateway 413; billing 78); start from a `git archive HEAD` copy in `.local/archive-final` on the default ports (shared services stopped meanwhile): start exit 0, verify 16/16, Phase 1 browser suite from the copy 59/3/0; pool form checked in the browser against the real API (partial PATCH accepted, pause sends only status, untouched form sends nothing); copy stopped with its services; shared services restarted, `muxai_dev` REBUILT from nothing 22:45Z and kept CLEAN for the owner (verify 16/16, stack UP on 3000/4000/4500); upgrade proof on HEAD (`muxai_test_upgrade_5`: 55 tables, 828 rows, none different; reconciliations 0); no test file deleted since `phase1-final`; Supply browser suite on ce67674 by ATLAS 52/52 (log read).
RUNNING: ASTRA's chaos re-run on the final code + H10 rehearsal, background task since 22:52Z (`.local/chaos-astra/summary.txt`; the 19:43Z summary is in `summary-1943-2005.txt`); about 25 minutes. Nothing else heavy may run.
Next: chaos green → `node .local/p2-accept.mjs` sections again on the real stack (final build), reconciliations → reset `muxai_dev` once more so the owner gets a clean demo database → commit docs → S-G5 and final acceptance rows (QA §3, BUILD_STATE gate table) → Persian final report (SUPPLY_SPEC §21 + readiness; open owner decision on subscription keys entered as metered or generic providers; folders left outside the repo; leftover ATLAS folders).

STATUS 22:13Z (H13:32) — supersedes the entries below where they differ.
D36 FIXED and committed: 2913727 (API: ORION, NOVA, VEGA) and 8b1feb0 (web forms send only changed fields: LUNA). Beyond VEGA's eight, four more were guarded on the way (pool `sharedOverflowAllowed`, account `dedicatedWorkspaceId`, provider and route `options`, `incidents/:id/resolve`). Left open by decision: deletion, rate limits, budgets, concurrency limits, quota groups, model context and output limits, gateway routing weights, creating things switched off, drafts.
ASTRA 22:08Z on a fresh database: six files (VEGA's three, ORION's two, NOVA's one) 50 passed; mutation check 22:10Z with the four controllers at HEAD: 17 failed; restored. Web 19 files, 172 passed.
RUNNING: full gate `final-3` on HEAD 8b1feb0 since 22:11:24Z (started detached from a shell call, not as a tracked task: read `.local/gates/final-3/summary.txt`; expected end about 22:36Z). Stack STOPPED. Every engineer idle. Uncommitted: docs only (BUILD_STATE, QA report, readiness, ATLAS's guides for D36).
Next: gate green → commit docs → reset `muxai_dev` (`.local/reset-dev.sh`), verify, Phase 1 browser suite → browser: the changed edit forms against the real API (rename a key, pause a pool, edit a provider name) → start from a `git archive HEAD` copy → S-G5, final acceptance → Persian report.

STATUS 22:02Z (H13:21) — supersedes the entries below where they differ.
HEAD 739aec4, tree was clean. Committed since 21:10Z: 264da68 (D33–D35), 6e55177 (web text), 34d7ee3 (adversarial tests independent of the time of day), 739aec4 (docs, soak and perf scripts, S-G4 closed 21:57Z).
Gate `final-1` (21:08–21:33Z) was green except `adversarial/crash.test.ts` (6 cases): the test read the capacity window 3 hours ahead, which after 21:00 UTC is the next day's; VEGA confirmed with the window rows, fixed the test (40 cases, stricter), ASTRA ran it green at 21:49Z. No product defect.
Real stack on HEAD's build 21:53–21:57Z: verify 16/16, slice 16/16, reconciliations 0; in the browser the waiting-holds notification with its link to the Reconciliation tab, and with `OPERATOR_SECOND_FACTOR=required` the enrolment refusal on Invite admin (nothing written). `muxai_dev` is now dirty (slice accounts suspended by enforcement after the restart): RESET before final acceptance.
Gate `final-2` was started 21:57Z and STOPPED by ASTRA at 22:00Z (not a result): VEGA's read-only review found D36 — eight more routes that fall under the rule (api-key PATCH; provider, route, model enable; pool PATCH, pool member PUT and bulk add_to_pool; policy activate; workspace-profiles PUT). All taken. Rule in full is in the QA defect log, D36.
RUNNING 22:02Z: ORION (D36 items 1, 5, 6, 8), NOVA (2, 3, 4, 7; first use since the first compaction), VEGA (sweep entries, attack cases). None runs vitest; ASTRA runs everything when all three hand back, then a mutation check. Stack STOPPED. LUNA, SOL, TERRA, ATLAS idle.
Next: three hand-backs → targeted run + mutation check → ATLAS adds the eight to the guides → commit → final gate alone (`bash .local/p2-gate.sh final-3`) → reset `muxai_dev`, start, verify, Phase 1 browser suite → start from a `git archive HEAD` copy → S-G5, final acceptance → Persian report.

STATUS 21:10Z (H12:29) — supersedes the entries below where they differ.
RC gate Performance DONE (ATLAS's six runs 20:56–21:04Z on build cd9d8a1, raw logs read by ASTRA): 36–40 requests a second at 5, 20, 50 clients with 1 and 10 synthetic accounts; 4 refusals at the concurrency limit in 14,006 requests; reconciliations 0 after each run. `docs/performance.md` rewritten. QA §5 and readiness §2 rows filled.
D33, D34, D35 FIXED in the tree, UNCOMMITTED: ORION guarded eight routes (operator `admin-invitation`, `link-reseller`, `reactivate`; reseller `customers/:id/admin-invitation`; workspace `invitations` and `members/:userId` when the role is not MEMBER, `invitations/:id/resend`, `members/:userId/reactivate`) and `isProven`; TERRA `billing/waiting.ts` (one definition for both reconciliation lists and the announcement); LUNA text; ASTRA the event comment in `ports.ts`; VEGA route classes and 28 attack cases; ATLAS docs.
ASTRA 21:07Z on a fresh database: VEGA's three files, ORION's two, `billing/alerts`: 9 files, 71 passed. Mutation check 21:08Z: without the two identity fixes 7 tests fail; restored.
RUNNING: full gate `bash .local/p2-gate.sh final-1` since 21:08:55Z (background task), stack STOPPED, every engineer idle. `docs/screenshots` restored.
Next: gate green → commit (API + tests; web text; docs + scripts) → S-G4 row → start stack, verify, slice → browser: enrolment refusal (needs `OPERATOR_SECOND_FACTOR=required`), step-up on an admin invitation, waiting-holds notification and its link → reset `muxai_dev`, Phase 1 browser suite → start from a `git archive HEAD` copy → S-G5 and final acceptance → Persian report.

STATUS 21:05Z (H12:24) — supersedes the entries below where they differ.
VEGA's attack on the two changes of 1f0c060 came back 21:00Z: 27 cases written in `test/supply/adversarial/{operator-enrolment,waiting-holds}.test.ts`, NOT RUN yet (waits for ASTRA's go after ATLAS's performance runs); by reading it expects 22 green, 5 red = three defects, all OPEN:
 D33 HIGH (ORION; ASTRA confirmed by reading `admin.controller.ts:124`): granting administrator rights over a workspace is not a guarded action (operator `admin-invitation`; workspace invitation as ADMIN, role change to ADMIN, resend; reseller admin-invitation; `link-reseller` to be checked). DECISION: every action that gives a person administrator rights over a workspace or hands a workspace to another party is guarded — operator routes always, workspace and reseller routes by step-up for a user with a factor. The web client answers `SECOND_FACTOR_STEP_UP` on any request, so no web change is expected.
 D34 LOW (ORION): a reset between the guard's two questions counts as proven; fix: no factor counts as proven only where it is not mandatory.
 D35 LOW (TERRA): usage waiting for an operator without a parked hold is not announced. DECISION: the announcement counts exactly what the reconciliation list shows, one shared definition. LUNA changed the sentence ("customer requests", not "held customer requests"; web notifications test 5 passed by its report) — uncommitted.
RUNNING 21:05Z: ATLAS (performance), ORION (D33, D34), TERRA (D35). VEGA and LUNA handed back; SOL, NOVA idle. Nobody runs vitest until ATLAS hands back.
Next: ATLAS hand-back → ASTRA runs VEGA's two files plus the owners' suites → all green → commit → S-G4 → final sequence as below.

STATUS 20:57Z (H12:16) — supersedes the entries below where they differ.
H11 soak PASS (ATLAS's run 20:17–20:47Z, report read by ASTRA as it was written): 25,880 requests through supply routing, 0 refused, 0 failed, p95 150 ms, no hold left, reconciliations 0, logs clean; API memory 312 → 648 MiB (highest 717).
Targeted run by ASTRA 20:48–20:54Z on a fresh `muxai_test_astra` (`.local/gates/targeted-2050/`): billing package 78 passed; api `test/identity test/supply/inventory test/billing test/supply/capacity`, the four second-factor tests and `test/isolation`: 90 files, 938 passed, 1 skipped, 0 failed. Web 18 files 159 passed; contracts 6; typecheck and eslint clean.
Committed: 1f0c060 (operators need a second factor where `OPERATOR_SECOND_FACTOR` requires it; daily notification of holds waiting for a decision; contracts 0.2.13) and cd9d8a1 (web text and links for both). HEAD = cd9d8a1. Not committed yet: docs (ASTRA, ATLAS), `tests/chaos/soak.mjs`, `tests/perf/*` — they change until ATLAS hands back.
RUNNING 20:57Z: ATLAS (six performance runs, then `docs/performance.md`, audit commands, README check), VEGA (writes attacks on the two changes; runs them only after ASTRA's go, when ATLAS is done). ORION, TERRA, LUNA, SOL, NOVA idle. ORION still waits for a go it no longer needs (ASTRA ran its tests).
Stack UP since 20:09Z on the build of 492bae8 (older than HEAD): rebuild before the final browser look.
Next: ATLAS hand-back → fill the Performance rows (QA §5, readiness §2) → go to VEGA → fix what it finds → S-G4 table → stop stack, `git checkout -- docs/screenshots`, final gate alone → commit → rebuild, verify, slice, browser look at the enrolment refusal and the waiting-holds notifications → start from a `git archive HEAD` copy → S-G5, final acceptance → Persian report.

STATUS 20:36Z (H11:55) — supersedes the entries below where they differ.
VEGA's read-only attack on COMMERCIAL_READINESS.md came back 20:29Z (13 items + missing limits); all taken into the document. Two are closed IN CODE, in flight, NOT YET TESTED (no vitest while ATLAS measures):
 (1) Operators must have a second factor: ASTRA added `OPERATOR_SECOND_FACTOR` (required | optional; unset = required in live, optional in demo) and `operatorSecondFactorRequired()` to `packages/config` + `.env.example` (typecheck clean). ORION: guarded actions answer 403 `SECOND_FACTOR_ENROLMENT_REQUIRED` for a platform operator without a factor; own factor cannot be turned off while required; exemptions unchanged. LUNA: message with a link to Settings.
 (2) Parked holds are announced: contract 0.2.13 event `holds.waiting_for_operator {side, count, oldestSince, occurredAt}` (ASTRA). TERRA publishes side `customer` from `billing.sweep-reservations`, VEGA side `capacity` from the capacity sweeper, every run while any RECONCILE hold waits; ORION turns it into one operator notification per side and UTC day; LUNA the two texts.
 COMMERCIAL_READINESS.md already describes both as done: if either is dropped, take the sentences out (H3 row, section 5 "Operators get a notification once a day", section 7 steps 4 and 7).
Decided NOT to change in code (owner decision in the final report): a subscription key entered as a metered provider, or connected through a generic provider kind without a supplier adapter, is outside what the software can check; approval records a document reference only. Stated as limits and activation rules.
Still to send to ATLAS after Phase B: restore warning for supply state in docs/operations.md (suspensions, holds and quota usage go back to the backup), `OPERATOR_SECOND_FACTOR` in the deployment checklist and live-mode section, the daily notification, README link to COMMERCIAL_READINESS.md.
RUNNING 20:36Z: ATLAS (soak, then performance), ORION, LUNA, TERRA, VEGA (five engineers). After ATLAS: give ORION, TERRA, VEGA the go for their targeted test runs, one after another.

STATUS 20:27Z (H11:46) — supersedes the entries below where they differ.
HEAD bdd0718 (LUNA + SOL small web changes, verified: ui 21, web 148, typecheck, eslint). Before it 1ae530b (S-G3 closed).
Own checks since 20:15Z: second factor (H3) in the browser end to end (enrolment, recovery code, step-up on Enable routing, audit entries; turned off again for the demo operator); upgrade proof repeated (clone `muxai_test_upgrade_4`: identical, reconciliations 0/0/0/0).
WRITTEN, UNCOMMITTED: `docs/COMMERCIAL_READINESS.md` (complete except the soak and performance figures of H11), QA report §8 (personal review), root `QA_REPORT.md` pointer to Phase 2.
RUNNING: ATLAS Phase B (soak with `--supply` since about 20:17Z, then six performance runs, ANALYZE command, doc notes; its edits to `tests/chaos/soak.mjs`, `tests/perf/run.mjs`, `tests/perf/pool.mjs`, `docs/security/dependency-audit.md`, `docs/SUBSCRIPTION_ACCOUNTING.md` are in the tree, uncommitted). VEGA: read-only attack on COMMERCIAL_READINESS.md (no test runs).
The stack on 3000/4000 still runs the build of 20:09Z (before bdd0718): rebuild after ATLAS finishes, then look at the web changes in the browser.
Next: ATLAS and VEGA hand-backs → fill H11 and performance → S-G4 → stop stack, `git checkout -- docs/screenshots`, final gate alone → commit → start from a `git archive HEAD` copy → final acceptance → Persian report.

STATUS 20:15Z (H11:34) — supersedes the entries below where they differ.
GATE S-G3 CLOSED 20:14Z. Own runs since 19:40Z: browser check of today's web changes (planning-rate form en/fa/375, refusal "another term covers this moment"); seven chaos scenarios 19:43–20:06Z all PASS (Test 13, RC gate Chaos); `muxai_dev` RESET at 20:09Z (fresh seed: 55 demo requests, 4 synthetic accounts; earlier acceptance data gone, recorded in the QA report); verify 16/16; Phase 1 browser suite 59 passed / 3 skipped / 0 failed (Test 16); H10 rehearsal PASS at 20:12Z (own run).
ASTRA's own mistake 20:07Z: a shell command with backticks inside double quotes started `.local/chaos-astra/run.sh` a second time beside the H10 rehearsal; it rebuilt `apps/api/dist-ch_astra_chaos` and the rehearsal's worker died (`ERR_MODULE_NOT_FOUND`); repeated alone, PASS. Rule: text with backticks goes through the Edit/Write tools or a quoted heredoc, never through a double-quoted shell string.
Stack UP since 20:09Z on the committed build (HEAD 492bae8) and a fresh `muxai_dev`. Uncommitted: CLAUDE.md (lock orders, money guard, one heavy suite at a time), this file, the QA report; `docs/screenshots` regenerated by the browser suite (never committed: `git checkout -- docs/screenshots` before the final commit).
Decision H12: the proposed overrides (`effect`, `mysql2` under the Prisma CLI) are NOT applied: 0 critical advisories, `pnpm audit --prod` clean, the four findings are development-only and unreachable, and both overrides would replace versions Prisma 7.10.1 pins exactly (migration tooling). Recorded as a triaged residual.
Next (ASTRA): tell ATLAS to start Phase B (30-minute soak, then recorded performance 5/20/50 with 1 and 10 accounts, ANALYZE command) → own browser check of the second factor (H3) → LUNA/SOL small accessibility and label fixes → S-G4 statuses → docs/COMMERCIAL_READINESS.md → final gate, final acceptance (git archive copy), Persian report.

STATUS 19:40Z (H10:59) — supersedes the entries below where they differ.
GATE s-g3b GREEN 19:11–19:36Z, run alone on the final tree: typecheck, lint, prisma validate, build exit 0; contracts 6, ui 21, synthetic 22, billing 78, gateway 413, web 138, api 165 files / 1786 passed / 2 skipped / 0 failed (`.local/gates/s-g3b/`). The first attempt (s-g3a) stopped at billing's money guard (two `Math` calls on times in economics; TERRA rewrote the lines, guard untouched).
COMMITTED: 077b308 (contracts 0.2.10–0.2.12, API and API tests: ORION, TERRA, VEGA, SOL), 2ca4182 (web and ui: LUNA, SOL), 9215ce2 (docs, compose, CI, agent logs: ATLAS, TERRA). Tree clean except this file and the QA report.
Stack UP since 19:37Z on the committed build: verify 16/16, slice 16/16.
All engineers idle with quiet trees.
Next (ASTRA): browser check of today's web changes → chaos scripts by ASTRA (Test 13) → tell ATLAS to start Phase B (30-minute soak, recorded performance 5/20/50 with 1 and 10 accounts, kill-api-idempotency, ANALYZE command) → Test 16 → close S-G3 → S-G4 statuses → docs/COMMERCIAL_READINESS.md.

STATUS 19:10Z (H10:29) — supersedes the entries below where they differ.
Last fix round is in: D27 (ORION 19:01Z), D28–D29 (SOL 18:51Z), D30–D32 (TERRA 18:56Z), form text for D32 (SOL). VEGA re-checked all of them (19:07Z): D27–D32 closed, no HIGH finding, no test red on purpose any more. Residuals from VEGA: R1 (a user with no workspace signs in, joins one between the two locks, and an operator deletes the account at that instant → the deletion gets 409 once, the repeat works; ORION, LOW), R2 (a fee on a later term that already has its own version changes nothing until a rate is published FOR THAT TERM; docs wording), a card with only stated rates continues into a dearer later term without an event, permanent storage failure after a paid media generation ends FAILED with the charge standing.
Everything since 7254129 is uncommitted (110 paths). Stack STOPPED 19:08Z. GATE RUNNING ALONE since 19:08Z: `bash .local/p2-gate.sh s-g3a` (background task byg74a0fj; output `.local/gates/s-g3a/summary.txt`; about 25 minutes). All engineers idle with quiet trees — nobody is to run a heavy suite until it ends.
Next: gate green → commit in owner groups → `start.ps1 -SkipInstall`, verify, slice → browser check of today's web changes → chaos by ASTRA (Test 13) → ATLAS Phase B → close S-G3.

STATUS 18:50Z (H10:09) — supersedes the entries below where they differ.
VEGA's re-check (18:46Z): D18–D26 all hold (renewals 10/10 after VEGA corrected its line 119 by the term rule; conflicts 9/9; sign-in: one session for six parallel uses of one code, wrong codes still throttled). Six new defects, assigned 18:48Z, LAST fix round before the gate: D27 (ORION: sign-in vs suspend/delete/factor reset deadlock, lock order), D28 and D29 (SOL: media upload left without a job; paid media result lost on a failed final write — both since Phase 1), D30 and D31 (TERRA: later terms and manual publications; landed cost from the book), D32 (TERRA; ASTRA withdrew two accepted limits: a publication must take effect inside its own term or at least not inside another term with a recorded cost). Red on purpose now: `adversarial/rates-by-term` 5, `sign-in` 3, `conflicts-files` 3.
After this round: VEGA re-checks the fixes only and adapts its D21 test to D32; anything new that is not HIGH is documented as a residual, not fixed, so the gate can run. Web is quiet and green in ASTRA's run at 18:42Z (ui 21, web 135, typechecks, eslint), including LUNA's Field accessibility change (aria-invalid / aria-describedby; ActionDialog checkboxes and raw file inputs not covered — residual).
Safety copy of the uncommitted tree: `.local/snapshots/tree-1848.patch` + `untracked-1848.tgz` (git-ignored).
RUNNING 18:50Z: TERRA, ORION, SOL. Idle: VEGA, LUNA, NOVA, ATLAS.

STATUS 18:37Z (H9:56) — supersedes the entries below where they differ.
VEGA's attack on the 17:24Z hand-backs (18:10Z): P2-11, D17, D18–D20 hold; the 409 mapping is clean on the money routes swept; no request is served without a capacity reservation (failed reservation → next account reserves and serves, one charge). Six new defects, all in today's code: D21–D24 (TERRA, planning rates after a term) and D25–D26 (ORION, a 409 that said nothing changed when something had).
RULE (ASTRA 18:12Z): a planning-rate version belongs to a term. A publication for a term that has not begun starts at that term's start; one for the running term ends when the next term's version starts; within a term the operator's latest publication wins over the automatic one.
Handed back since (uncommitted, claims): ORION 18:33Z — D25, D26, plus two of the same shape found by reading (second-factor sign-in: code, previous-session revocation and new session in ONE transaction — diff read by ASTRA; refresh-quota follow-up), generic conflict message without the promise. TERRA 18:36Z — D21–D24, new `economics/rates-and-terms.test.ts`; VEGA's `renewals.test.ts` 9 of 10: line 119 expects the pre-rule behaviour and is to be corrected by VEGA (decision ASTRA; QA §7 when done). ATLAS about 18:20Z — docs for today's changes (ANALYZE after restore/bulk load — command not run yet, error codes, renewal procedure, reasons, health label), compose/CI kept current. VEGA about 18:28Z — `one-figure` made independent of machine speed (QA §7).
Accepted: a lost import summary audit entry after five conflicts (log error; each account has its own entry); a rate may be published for a term that is over (counts from now; the only way to state a rate in a free term).
RUNNING 18:37Z: VEGA (re-check of ORION's D25/D26 and sign-in, sweep of the unswept routes, then D21–D24 and its line 119), SOL (planning-rate form hints for the term rule). Everyone else idle.
LESSON: two heavy suites side by side on this machine produce false reds (TERRA's run failed on a 30 s limit while VEGA had 25 active queries). The gate runs alone.
Next: VEGA and SOL hand back → `scripts/stop.ps1` → `bash .local/p2-gate.sh s-g3a` alone → commit → rebuild, verify, slice → browser check → chaos by ASTRA (Test 13) → ATLAS Phase B → close S-G3. S03 target for S-G3 was H12 (20:40Z); it may slip; the attack rounds on today’s rate code took the slack. Freeze stays 04:40Z.

STATUS 17:24Z (H8:43) — supersedes the entries below where they differ.
ALL owners have handed back; everything is uncommitted in the tree (about 60 files) and waits for VEGA's check and ASTRA's gate run:
- TERRA: P2-11 (close timeout 300 s for that transaction only; usage query; `lockForEntry` → 409 SUPPLY_EXPENSES_BUSY), D16 (`term-rates.service.ts`, event `supply.rates_after_term`, marker row), D17 (`service-facts.ts`). `settlement.test.ts` dates moved 2021 → 2018 (collision with VEGA's month-close test; figures unchanged). Keep 2018 free of bookings in other suites.
- ORION: P2-12, D12, D13, D18, D19, D20; new `common/database-conflict.ts` (deadlock / serialization failure → 409 CONCURRENT_CHANGE under /api); operator notifications for the three rate outcomes.
- VEGA: D14 and adversarial tests (restructure, restructure-races, in-service, planning-rates, month-close, idempotency additions).
- LUNA, SOL: health label and hint (P2-13), three not-in-service labels and links, economics page follows ?account=, SUPPLY_EXPENSES_BUSY text, no-rate marker display, PlanningRateNotice, three notification texts. Web run by ASTRA 17:13Z: 131 passed, typecheck and eslint clean.
- ASTRA: contracts 0.2.10 (three reasons), 0.2.11 (event), 0.2.12 (`SUPPLY_NO_RATE_MODEL_ID`).
Decisions 17:10–17:25Z: the rates-after-term event may be lost on a crash (in process, like the margin breach; audit log keeps it); D20 applies to additive parent changes too, a group without accounts stays free; notification params carry no accountId (link opens the economics page without selecting the account) — residual.
RUNNING 17:24Z: VEGA only (attacks TERRA's P2-11/D16/D17, then ORION's D18–D20 and the 409 mapping). Everyone else idle with quiet trees.
Next: VEGA hands back → fixes if any → `scripts/stop.ps1` → `bash .local/p2-gate.sh s-g3a` (fully green) → commit → rebuild, verify, slice → browser check of today's web changes → chaos by ASTRA (Test 13) → ATLAS Phase B → close S-G3.

STATUS 17:05Z (H8:24) — supersedes the entries below where they differ.
ORION fixed D12 and D13 (handed back 16:44Z; diff read by ASTRA: `lockGroupLinks` on the agreement row, archived accounts count in a parent change). VEGA re-attacked (handed back 17:02Z): both hold in every variant; three new defects, all ORION, assigned 17:03Z: D18 (take-over ends outside a used-up limit; own groups read before the counters are locked), D19 (edit with group change + former reference deadlocks with a request: customer 503, operator 500 under load), D20 (hold on another account of the group does not stop the group's parent change — rule: any hold in, on or above the group refuses). 5 red tests on purpose in `adversarial/restructure-races.test.ts`.
Handed back, uncommitted, not yet run by ASTRA: LUNA (P2-13 health label + hint; labels and links for the three new not-in-service reasons), SOL (economics page follows `?account=`), ORION P2-12, VEGA D14 and round-3 tests.
Accepted exception: `mails.queue` enqueues through pg-boss's own pool inside a transaction (identity account and invitations); moving it after the commit would lose at-least-once.
RUNNING 17:05Z: ORION (D18–D20), TERRA (P2-11, D16, D17 — long run, since about 16:20Z). Idle with quiet trees: VEGA, LUNA, SOL, NOVA, ATLAS.
Next: ORION and TERRA hand back → VEGA checks D16, D17, D18–D20 → full gate run → commit → rebuild → chaos by ASTRA → ATLAS Phase B → S-G3.

STATUS 16:40Z (H8:00) — supersedes the entries below where they differ.
VEGA round 3 handed back 16:33Z (claims; its tests are in the tree, uncommitted): D12 and D13 (ORION, HIGH, open — a limit or hold left behind by restructuring quota groups around an archived account / by two concurrent edits; 4 red tests on purpose in `adversarial/restructure.test.ts`), D14 (VEGA, fixed: dispatch also checks the account's current groups), D15 = P2-11 (TERRA, in work). Held under attack: edit-under-limit (no deadlock, exact books), overview vs router over 8,064 combinations, planning rates under concurrency, month close with four runs and a killed session, idempotency × capacity.
ORION P2-12 handed back 16:35Z: a no-work run was already cheap (65 ms at 2,400 accounts); real defect fixed: a hanging notice subscriber blocked the job (now 10 s per notice, 30 s per run); `archiveLeftovers` in three suites.
DECISIONS 16:36Z: (D16) a renewal at a different landed cost publishes a new version of every derived planning rate from the stored inputs in the renewal's transaction; operator-stated rates stand with a notice; unknown inputs mean no rate. (D17) contract 0.2.10 adds not-in-service reasons NO_ACTIVE_POOL, CONNECTION_DISABLED, NO_PLANNING_RATE (in the tree, uncommitted; contracts typecheck clean). Not doing: the query-count reduction (122 queries per served capacity request) — recorded as a residual with the measured throughput; correctness before speed this close to the freeze.
RUNNING 16:40Z: ORION (D12, D13, mail enqueue inside a transaction), TERRA (P2-11, then D16, D17; must remove its zz-* scratch files, which break the api typecheck), LUNA (labels for the three reasons). Idle: VEGA (quiet tree), NOVA, SOL, ATLAS.
Next: hand-backs → VEGA re-attacks D12/D13/D16/D17 fixes → full gate run → commit → rebuild → chaos by ASTRA → ATLAS Phase B → S-G3.

STATUS 16:29Z (H7:48) — supersedes the entries below where they differ.
HEAD 7254129. Context was compacted at about 16:24Z; this block is the resume point.
RC gate Mode: PASSED by ASTRA's own boot at 16:26Z (live mode on the empty database `muxai_test_astra_live`; details in SUPPLY_QA_REPORT §5; probes `.local/mode-live.mjs`, `.local/mode-live2.mjs`, API log `.local/accept/mode-live-api.log`). The live API was stopped; the normal stack was restarted at 16:27Z (verify 16/16). NOTE: that build was made from the tree with VEGA's, TERRA's and ORION's uncommitted work in it — rebuild after the next gate run.
H9 checked by ASTRA: `/api/admin/system/metrics` has the supply block (capacity, in flight, holds, sweeper lag, open incidents, four reconciliations) and job queue lag.
NEW DEFECT P2-13 (ASTRA, wording): System Health shows "Subscriptions admitting requests: 216 of 284" while the overview says 0 in service; the figure is capacity room only (quota, concurrency, holds). Assigned 16:33Z to LUNA: relabel in en and fa and point to the Supply overview.
H12 decision pending a quiet tree: the proposed overrides (`effect`, `mysql2`, both under the Prisma CLI, development only; `pnpm audit --prod` is clean) are tried only when no engineer is running, with generate, upgrade proof and build re-run; otherwise recorded as a residual.
RUNNING: VEGA (adversarial round 3), TERRA (P2-11), ORION (P2-12), LUNA (P2-13). Idle: NOVA, SOL, ATLAS (Phase B waits for ASTRA's word).
Next: unchanged from 16:20Z — hand-backs → read the diffs → full gate run → commit → rebuild → ASTRA re-runs chaos (Test 13) → ATLAS Phase B → close S-G3 → S-G4 statuses → docs/COMMERCIAL_READINESS.md.

STATUS 16:20Z (H7:40) — supersedes the entries below where they differ.
HEAD e17c1ad (+ QA/state edits). Committed since 8fcbe43: 74d3741 (planning cost-rate form, SOL + LUNA; used by ASTRA in the browser in en and fa), f560594 and 3d9c8ba (state, QA), e17c1ad (ATLAS: chaos kill-before-dispatch, H10 rehearsal script, e2e, docs).
ASTRA own acceptance on the real stack is DONE for Tests 1–12, 14, 15, RC gates Idempotency and Leak check, and a browser pass (SUPPLY_QA_REPORT §4, §5). Stack up since 15:58Z on build 74d3741.
ATLAS Phase A handed back 16:10Z (claims, not yet re-run by ASTRA): Supply e2e 52/52 on the second run (first run 46/52: 4 by a spec that previewed an empty pool — spec adapted; 2 `ERR_NETWORK_CHANGED`, not reproduced), Phase 1 browser suite 59 passed / 3 skipped / 0 failed, verify 16/16, chaos a, b, c and kill-before-dispatch all PASS with reconciliations 0, H10 rehearsal PASS (backup/restore, key and pepper rotation, upgrade from Phase 1). `kill-api-idempotency` not re-run.
NEW DEFECTS (TERRA’s measurements): P2-11 month close cannot finish an account-month of about 190,000 requests (15 s transaction timeout) — fix A + B ordered, TERRA running; P2-12 expiry job/test grows with the database — ORION running.
RUNNING 16:20Z: VEGA (adversarial round 3; is editing its own `capacity-reservations.service.ts` and adding adversarial tests — uncommitted), TERRA (P2-11), ORION (P2-12). Idle: NOVA, LUNA, SOL, ATLAS (Phase B — soak and recorded performance — waits for a quiet machine).
Next: when VEGA, TERRA, ORION are quiet → full gate run → commit → ASTRA re-runs the chaos scripts (Test 13) → ATLAS Phase B → close S-G3, then S-G4 statuses. Deferred: query-count reduction (122 per served capacity request; 36 requests a second with 20 clients here) — decide after ATLAS’s performance figures.

STATUS 15:50Z (H7:10) — supersedes the entries below where they differ.
HEAD 8fcbe43. Everything that was in the tree at 15:18Z is verified and committed: 14dfbb0 (ORION, VEGA, NOVA: pool-starvation family, limitsInForce, pool-of-one suites, edit-under-limit rule, secret-text rule), 1560f43 (TERRA: overview in-service rule, one unknown-usage rule, Test 12 fix, pool-of-one suite), 8fcbe43 (LUNA, SOL web fixes). Full run 15:19–15:41Z: api 147 files, 1628 passed, 2 skipped, 0 failed; contracts 6, ui 13, synthetic supplier 22, billing 78, gateway 413, web 108; typecheck, lint, prisma validate, build exit 0. S-G2 closed.
Stack restarted 15:41Z on the committed build (muxai_dev in place): verify 16/16, slice 16/16.
ASTRA own acceptance on the real stack (`node .local/p2-accept.mjs <t2 t3 t4 t5 t6 t8 t9 t10 t11>`, outputs `.local/accept/`): Tests 2, 3, 4, 5, 8, 9, 10, 11 PASSED (details in SUPPLY_QA_REPORT §4). Test 6 (20 runs of 200 parallel) running since 15:49Z. Still to do by ASTRA: Tests 1 (50 subscriptions through import and API, lifecycle), 7 (clocks: automated only on the stack), 12, 13 (with ATLAS chaos), 14, 15 (hand recomputation), 16.
NEW FINDING (LUNA real-API pass): no screen creates a planning cost rate (`POST /cost-rates`), so a new subscription cannot be put into service from the UI (`cost_unknown`). Assigned 15:42Z to SOL (form in account economics, step-up, tests, real-stack check); LUNA links to it afterwards.
RUNNING 15:50Z: SOL (cost-rate form), ATLAS Phase A (Supply e2e re-run, Phase 1 browser suite, chaos a/b/c on its own instances, H10 rehearsals, docs); ATLAS Phase B (30-minute soak, recorded performance 5/20/50 with 1 and 10 accounts) waits for ASTRA’s word that the machine is quiet. ORION, VEGA, NOVA, TERRA, LUNA idle, trees quiet.
Left outside the repository by engineers (ASTRA does not delete outside the repo; tell the owner): TERRA `C:\Users\User\AppData\Local\Temp\tmp.PdUHn8r9bW`, LUNA `C:\Users\User\AppData\Local\Temp\luna-real\` (test logins of two demo users LUNA created in muxai_dev). muxai_dev now also holds LUNA’s walk objects and ASTRA’s "Accept …" objects: reset it before final acceptance.
Next: finish Test 6; Test 1 and Test 15 own checks; browser pass of the overview and the new form in fa and en; close S-G3; then S-G4 (H-items) and tell ATLAS to start Phase B.

STATUS 15:18Z (H6:38) — supersedes the entries below where they differ.
HEAD c3487a0. Committed since 8a7a418: 25e107c state/QA, 321acf2 CLAUDE.md (rule: inside a transaction only its handle may query), c3487a0 contracts 0.2.9 (`SupplyAccountSummary.routingEnabled`, required).
IN THE TREE, UNCOMMITTED, handed back by their owners, NOT yet re-run by ASTRA (69 files): the pool-starvation fixes and pool-of-ONE suites (`apps/api/test/single-connection.ts` hook by ORION; ORION inventory 7 hits, NOVA policy activation + provider move, VEGA `limitsInForce` / `heldCount({transaction})` / `lockCountersOf`, TERRA billing + economics suite and Test 12 fix), TERRA's overview rule, SOL's and LUNA's web fixes. Commit ORION + VEGA + NOVA together (NOVA's `providers.service.ts` and ORION's `directory.service.ts` depend on each other), TERRA's overview together with ORION's `routingEnabled` line.
Test 12 stall — cause found by TERRA (not a lock): the test clock was in 2029 and the month-close job closed 4,048 months of 140 accounts left by earlier test files. Fix in tests only: `settlement`, `worked-example`, `periods` use dates before all other test data; no figure, assertion or timeout changed. Production: one short transaction per account-month, 5.6 ms each when empty (measured 2,380 in 13.3 s), every month committed, resumable, two workers safe; pg-boss lease 15 min. NOT measured: months with heavy usage; overrun of the lease is read from pg-boss code, not tested → readiness note.
Decision 14:40Z (edit under a limit): an account edit is refused only for limits, exhaustion, usage or in-flight work on the scopes the edit LOSES (group being left, parents no longer above it, the agreement only if it changes); an open enforcement HOLD on the account or any scope above it still blocks a group change.
Decision 14:45Z (overview): `accounts.active`, capacity and "days of cover" count only accounts the router could use now (routable state, routing enabled, agreement APPROVED and valid now, current paid term, no open hold). The rest are listed in `accounts.notInService[{accountId, accountName, reasons}]` (reasons: AGREEMENT_NOT_APPROVED, AGREEMENT_SUSPENDED, AGREEMENT_NOT_VALID_NOW, ACCOUNT_STATE, NO_CURRENT_TERM, ROUTING_OFF, ENFORCEMENT_HOLD) and never added to "available". Known limit: the consumption pace comes only from accounts in service.
Decision 14:45Z (one figure): `unknownUsageAttempts` follows one rule in economics and usage — attempts held at an upper bound are included, counted once (GREATEST of the two counts per record).
Gate tests must be deterministic: ORION's secret-text test runs a seeded corpus (100,000 keys × 3 encodings, 0 misses expected); the rule itself was tightened (it accepted about 1 in 13,000 random base64 keys).
RUNNING 15:18Z: VEGA (reviews the one-figure rule, updates `one-figure.test.ts:170`), SOL (economics caveat from `notInService`), LUNA (real-API browser pass, reason labels). ORION, NOVA, TERRA idle with quiet trees; ATLAS idle, waiting for the signal. api typecheck is clean at 15:17Z.
Stack still UP on 3000/4000/4500 with the 14:13Z build (no `notInService` yet). Stop it before the gate run.
Next: when VEGA, SOL, LUNA are quiet → `scripts/stop.ps1` → `bash .local/p2-gate.sh s-g2b` (must be fully green) → commit → rebuild, restart, verify, slice → signal ATLAS → S-G3.

STATUS 14:16Z (H5:36) — supersedes the entries below where they differ.
Tree at HEAD 8a7a418 was clean at 14:11Z. Committed after the gate run: f6c6871 NOVA (D11, stoppedByUs, DEGRADED re-check), a6dd02a VEGA (round 2, markDispatched positive list, adversarial suite; defects.test.ts reproductions moved into regular suites — mapping checked by ASTRA), 0aa815f TERRA (D9, refused attempts, pool deadlock on repeated request, shared-state restore), 8a7a418 contracts 0.2.8 (transaction option on providerUsage and heldCount; SupplyCapacityPort.limitsInForce).
NEW DEFECT FAMILY (pool starvation): code inside an open transaction that reads through the pool. TERRA fixed billing (repeated request). Read-only scans: ORION 7 hits in supply/inventory (worst: limits-in-force calls capacity.availability() while holding FOR UPDATE on capacity counters — can stall customer reservations), NOVA 2 hits on operator routes (policy activation, provider move), TERRA none further in billing/economics. Rule: inside a transaction only its handle may query (to be added to CLAUDE.md).
RUNNING since 14:12Z: VEGA (implements limitsInForce and heldCount transaction option — the tree does NOT typecheck until then; scans capacity; pool-of-one test), ORION (hits 1–6, providerUsage transaction, test-only pool-of-one hook in PrismaService), NOVA (hits 1, 2, concurrency tests), TERRA (Test 12 stall: find the cause, do not raise the timeout; pool-of-one runs for billing/economics). LUNA, SOL, ATLAS idle.
The integration stack is UP (API 4000 PID from start.ps1, worker, web 3000, synthetic supplier 4500) on muxai_dev = Phase 1 demo data + both Phase 2 migrations + supply seed; the 4 seeded synthetic accounts were SUSPENDED by the slice script and slice suppliers/accounts were added (reset muxai_dev before final acceptance). ASTRA is doing the browser pass of the Supply section (operator, en then fa). Stop with scripts/stop.ps1 before any heavy run.
Next: finish browser pass; when the four are quiet → full gate run (must be fully green) → S-G3 (Tests 1–15 inspected) → signal ATLAS (scenario c, soak, performance, H10, e2e re-runs) and LUNA/SOL real-API pass.

UPDATE 13:14Z: committed 9126336 ORION (activation guard, identity check, text rule; ASTRA 13:08–13:13Z: test/supply/inventory + test/identity 36 files 373 passed, eslint clean) and bfb89e0 web (LUNA + SOL; ASTRA 13:02Z web 102). Reconciliations on the upgraded clone muxai_test_upgrade_3: ledger, procurement, capacity, inventory all 0 (13:08Z). NOVA handed back D11 plus malformed-output = whole hold (`UpstreamError.stoppedByUs`) and DEGRADED re-check (claims gateway 412, routing 139; uncommitted, not re-run by ASTRA); NOVA is making one port-sensitive Phase 1 unit test stable. Waiting: VEGA (markDispatched positive list, route-classes), TERRA (settings leak, PlanPipe removal). Slice script ready: `node .local/p2-slice.mjs` (needs the stack on 4000/4500 with the supply seed in muxai_dev).

Four engineers are running (VEGA final adversarial runs, TERRA on D9 and refused-attempt fees, LUNA on credential refusal texts and take-over dialog, ATLAS on the inventory reconciliation check and docs). ORION, NOVA, SOL are idle. ASTRA started the FIRST full gate-script run on the Phase 2 tree at 12:28Z (`.local/gates/full-1/`), tree not fully quiet. VEGA reports D1–D8 pass in the tree and moved to the regular suites; D9 open (TERRA); D10 (stalled process) fixed by NOVA and proven by VEGA's write-ahead test, pending ASTRA's run. Gate S-G2 waits for NOVA and ORION to hand back.
Regression found by ASTRA 11:25Z: Phase 1 `test/studio/media.test.ts` "keeps the hold for review when the route times out" fails with NOVA's uncommitted route-settings cache; NOVA must validate the cache per request or drop it, and run the whole api suite before handing back. Open e2e defects E1 (NOVA, LUNA), E2 (LUNA).
Open defects: D1 (NOVA), D2 high (ORION), D3 (ORION, TERRA, NOVA), P2-5 (NOVA, TERRA) — VEGA reports D1–D3 pass with the uncommitted fixes; D4 high (NOVA, TERRA: second factor missing on provider credential/purchase routes and reconciliation resolution), D5 (TERRA, ORION: second factor for workspace admins who enabled it), D6 and D7 high, D8 (ORION: one supplier-side account = one MuxAI account, keyed credential fingerprint history; needs a SECOND additive migration, to be proven on the Phase 1 clone). `test/supply/adversarial/defects.test.ts` is red on purpose until they are fixed.
Decision 11:36Z (D6–D8): one supplier credential belongs to one MuxAI account, also inside one agreement — credential sharing/linking between accounts is WITHDRAWN (a hold or own limit on one account was bypassed through the other). ORION adds `supply_identity_keys` (one sealed HMAC key) and append-only `supply_account_identities` (keyed credential fingerprints and former supplier account references) in a second additive migration `phase2_supply_credential_identity`; several subscriptions behind one key are one account with several terms. ORION's Phase 2 sharing tests change to assert the refusal (to be logged under test changes).
Decision 11:44Z (replaces decision 2 of 11:14Z in its mechanism): ASTRA found by reading the code that a process stalled past the interrupted-request deadline could resume and send a new attempt for a request already closed with its customer hold released; NOVA confirmed. New design: the request-level write-ahead mark (`dispatching`, conditional on status PENDING) is written right before EVERY adapter call, after the capacity mark. `dispatched_at IS NULL` proves "nothing sent" on every plan; billing's existing sweep (`claimUndispatched`, reason UNDISPATCHED) is the single release path; the capacity-only proof and `releaseAbandoned` are removed. A kill between the two marks ends with the customer released and the capacity reservation in RECONCILE.
Decisions 11:14Z: (1) the router no longer refuses `QUOTA_EXHAUSTED` on status alone, the engine's block decides at reserve; (2) a request provably never dispatched (no write-ahead dispatch mark) has its customer hold released by `gateway.close-interrupted` through the billing port; anything dispatched stays RECONCILE.
Contract 0.2.6 (131699e): `SupplyCostPort.effectiveUnitCostsOf`, batched and never cached. Decision: cost rates, margin inputs, agreement/account/pool/term status, holds, quota state and capacity are never cached across requests (NOVA's 2 s cost-rate cache broke TERRA's Test 11 and was ordered out).
Decision: a real CSV import needs the second factor like terms and renewals; a dry run does not.
Open defect P2-5 (estimated usage not stored on the served attempt; economics and usage screen disagree): NOVA and TERRA, sent 11:03Z.
Open finding (performance): one served capacity request costs about 126 SQL queries (NOVA's
measurement); NOVA is reducing it, other owners' shares will be assigned from its per-phase table.

## Phase 2 contract decisions (ASTRA; these settle open points in S02–S06)

1. `packages/contracts/src/supply.ts` is normative. Additions to S04: `markDispatched` on the
   capacity port (the Phase 1 `dispatched_at` is per request and set before routing, so vector C8
   needs a per-reservation mark); `reserve` carries `modelId`, `workspaceId`, `holdForMs`;
   `settle` carries `definitiveError` and `quotaSignal`; enforcement holds live in the capacity
   engine (`placeHold`, `liftHold`); `SupplyConnectionPort` (NOVA) lets inventory verify an
   account and refresh quota; `SupplyCostPort.recordTermExpenses` is called by inventory inside
   the transaction that creates a term; `capacityScopes` and `workspaceProfile` on the directory.
2. Failed attempt that reached the supplier: a definitive supplier error before content counts
   1 request plus the input estimate; a timeout, abort or cut stream without usage counts the
   whole hold. Reported usage always wins (refines S05 §4).
3. Enforcement: a policy restriction places a durable hold on the account, its quota groups and
   its agreement. An authentication failure places a durable hold on the account, and for that
   request no other source of the same quota group or agreement is tried; a second
   authentication failure on another account of the same scope while the first is unreviewed
   escalates the hold to the shared scope. Holds are lifted only by an operator.
4. A capacity-type account without any quota definition never routes (`no_quota_defined`).
5. Reservation crossing a window boundary: the hold is removed from the window it was taken on;
   the consumption is counted in the window current at settle time. Never dropped.
6. Late settle of a `RECONCILE` reservation is allowed once and replaces the estimate.
7. Agreement scope: `customerScope` `ANY` or `RESTRICTED` (permitted segments or workspace IDs);
   workspace segment, data tags and dedicated mode are operator-managed supply data
   (`SupplyWorkspaceProfile`); an unclassified workspace fails a restricted agreement.
   `capacitySharing: NONE` requires the account to be dedicated to one workspace; `WITHIN_POOL`
   requires a pool with an explicit workspace list.
8. `AgreementGate.check` is one pure function in `packages/gateway/src/supply/` (NOVA), it
   checks status, approval record and dates itself on every attempt; ASTRA reviews it.
9. One `SupplyCredential` may be referenced by several accounts (enterprise agreements).
   The existing AES-GCM `CredentialVault` is reused through its token, bound to
   `supply-credential:<id>`.
10. HTTP ownership changes to S04 §5: `renewals` (records and upcoming list) is ORION's;
    `overview` is TERRA's and is composed through the ports; `procurement/plan` stays TERRA's.
11. Raw SQL (constraints, triggers) lives flat in `apps/api/src/domains/supply/sql/`, one file per
    owner (`10-inventory.sql`, `20-capacity.sql`, `30-routing.sql`, `40-economics.sql`).
12. TERRA starts with Wave 1 (not at hour 3) so that the first Phase 2 migration contains all
    four supply schema files.
13. New `RouteAttempt` fields are optional (absent = Phase 1 metered route), so every Phase 1
    producer and test keeps compiling unchanged.

## Open decisions and notes for integration (ASTRA)

- DEVIATION from S06 §7 ("one rounding rule for both"), decided 09:25Z: the customer ledger keeps
  its Phase 1 rule (`grossMarginBps` rounds down, "a margin is never overstated", stored per usage
  record); supply unit-economics ratios round half up, as SPEC §14's own example requires (47.83 %,
  91.67 %). Reason: changing a stored financial figure's rule in the tested ledger for a 1 bps
  cosmetic alignment is a regression risk with no benefit. Both rules must be stated in
  `docs/SUBSCRIPTION_ACCOUNTING.md`.
- TERRA rules accepted: a fixed-capacity attempt whose fees are all zero costs exactly 0;
  `INCREMENTAL_USAGE` expenses are refused in term expenses and are only for fees not metered per
  request; a cost-rate version is the account's complete rate card and is replaced, never edited.

- An account stores its own `supplyType` and the provider has `supply_type`: the provider's is
  authoritative for routing; ORION restricts account types to capacity types; check for a
  mismatch at integration.
- ORION's agreement machine has no APPROVED → PENDING_VERIFICATION: the slice uses `suspend` and
  a second never-approved agreement.
- H12 proposes overrides for `effect` and `mysql2` (dev-only, unreachable): try in Wave 3 on a
  quiet tree; not applied now. Embedded PostgreSQL binaries ship no licence texts: readiness item.
- Defect P2-1 (source file ignored by git) fixed in 64bd716; final acceptance starts from a
  `git archive` copy.

- 09:55Z contracts 0.2.1 (0bd1dd8): `CapacityScopes.poolMaxConcurrency` (ORION fills, VEGA enforces
  the limit of the reservation's pool) and `SupplyDirectoryPort.quotaGroupExists`.
- VEGA's behaviours stricter than S05, all confirmed: holds crossing a window boundary keep limiting
  the new window until settled; `markDispatched` is false when the reservation expired or its scope
  got an enforcement hold; a closed attempt number cannot be reserved again; `settle` places the
  AUTHENTICATION / POLICY_RESTRICTION hold itself (NOVA's `placeHold` is idempotent and adds the
  incident); a second authentication failure escalates to the narrowest shared scope; exhaustion
  without any known reset time blocks for at most one hour (a definition's window reset wins).
- `QUOTA_EXHAUSTED` account state is moved in both directions by VEGA's engine after the admission
  block is committed; the block is the source of truth, the state its display.
- Hybrid ordering in Wave 1 is fixed "paid capacity first, then metered"; it becomes the routing
  policy's decision in NOVA's Wave 2 (default unchanged).

- Contracts 0.2.2 (a4a0fa9) `RouteCost.providerId?`; 0.2.3 (e312378) clause `routing_strategy`,
  `IncidentInput.modelId`, `sourcesFor({accountIds})`, `SupplyDirectoryPort.pools`; 0.2.4 (ade1e4c)
  configurable alert percents, `supply.margin_breach.severity`, `billing.exchange_rate_expiring`.
  Env: `API_KEY_PEPPER_PREVIOUS` added.
- Routing policies are served at `/api/admin/supply/routing/policies` (pools and models), not
  `pools/:id/policy` as in S04.
- H6: ORION keeps a cross-network sign-in block that applies only on a network the user has not
  used in 30 days, so the two Phase 1 assertions stay; residual goes to COMMERCIAL_READINESS.
- Migration approvals: enum additions (`gateway_settlement_state` UNKNOWN, request status
  INTERRUPTED) and the widened CHECK `billing_alerts_values_check` (1..100) are approved as
  additive / data-preserving; one migration `phase2_supply` is cut after VEGA's schema is final.
- Work verified by ASTRA but not yet committed sits in the tree with in-progress hardening edits
  of the same owner; it is committed at the owner's next hand-back.

## Deviations from the planning pack (still in force from Phase 1)

Project-local data services instead of Docker; no BullMQ on Garnet (pg-boss through
`JobRegistry`); worker is `apps/api/src/worker.ts`; packages export TypeScript source; no
pgvector. Details in `CLAUDE.md` and `docs/history/phase1/BUILD_STATE.md`.

## Known issues carried from Phase 1

- Never exercised: Docker/compose, CI, BullMQ, a reverse proxy, real SMTP, every real AI provider
  (all adapters "Implemented but unverified").
- No idempotency on synchronous `/v1` requests (H1). DNS rebinding against custom upstream hosts
  (H2). No second factor (H3). No key or pepper rotation command (H4). Fixed alert thresholds,
  exchange rate without expiry (H5). Login lockout by e-mail can be triggered by anyone (H6). CSRF
  secret stored in clear; profile edits and workspace switches not audited (H7). CSP allows
  inline script and style (H8).
- Defect 28 (unreproduced): a first-run seed failed twice under load in one engineer's run.
- Shared tree: a full test run while an engineer is mid-edit gives false failures.
- Leftover `.data\atlas space test\` (≈1.8 GB). The owner was asked once and did not answer. Do
  not delete it and do not ask again.
- Phase 1 incidents (exposure of a dev port for a few minutes, a port slip) are described in
  `docs/history/phase1/BUILD_STATE.md`. Every dev server is started with `--hostname 127.0.0.1`.

## Test results (latest run only; history in QA_REPORT.md and docs/SUPPLY_QA_REPORT.md)

- 08:55–09:01Z S-G1 gate on the scaffold: same counts as the baseline, all green.
- Per-engineer suite runs up to 10:56Z are in the verification log of `docs/SUPPLY_QA_REPORT.md`
  (all green).
- 12:28–12:56Z first full run `full-1` on a tree being edited: api 1488 passed / 41 failed / 21 skipped;
  packages green; build ok. NOT a gate result. See STATUS 13:05Z above. Output: `.local/gates/full-1/`.
- Gate script: `bash .local/p2-gate.sh <label> [--push]` (use `--push` until the Phase 2 migration is cut).

## Next executable actions

1. VEGA's Wave 2 hand-back: read the new capacity code, run `test/supply/capacity` and
   `test/supply/adversarial`, assign defects it found to their owners.
2. DONE 11:15Z: migration `20261223111423_phase2_supply` cut, proven on the Phase 1 clone, committed d9e717f.
   The gate script no longer needs `--push`.
   11:39Z: second migration `20261223113825_phase2_supply_credential_identity` cut, proven the same way
   (clone 3: 7 migrations, 36 new tables, Phase 1 data identical), committed 66b4d7f. Service code for it
   is still in progress (ORION).
3. Gate S-G2: quiet tree, `bash .local/p2-gate.sh s-g2`; reset `muxai_dev`; run start/verify/stop
   scripts on 3000/4000/4500 with the supply seed; S03 §4 slice by hand over HTTP; Tests 4, 5, 6;
   all reconciliations zero. Then LUNA and SOL real-API browser pass; ATLAS scenario (c), soak,
   recorded performance, H10 rehearsals.
4. Gates S-G3 (Tests 1–15, UI in both languages), S-G4 (H-items), freeze S-G5 at 04:40Z.
5. Final acceptance must include a start from a `git archive HEAD` copy (defect P2-1).
