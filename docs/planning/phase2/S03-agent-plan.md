# S03 — Phase 2 Agent Plan

Hours are measured from the Phase 2 start time that ASTRA records in `BUILD_STATE.md`.
Budget: 24 hours, feature freeze at hour 20. Finish early if everything is verified.

Everything in `CLAUDE.md` and in Phase 1's `03-agent-plan.md` §1, §9 and §10 (delegation
rules, review protocol, context discipline) still applies. This document adds to them.

## 1. Team

| Name | Model | Phase 2 responsibility |
|---|---|---|
| ASTRA | Fable (main session) | Baseline, contracts, integration, review, acceptance, final report |
| ORION | opus | Supply inventory, agreements, credential vault, lifecycle, pools data, all migrations; hardening H3, H4, H6, H7 |
| NOVA | opus | Supply source abstraction, eligibility, strategies, hybrid routing, decisions, simulator, health and incidents, synthetic adapter; hardening H1, H2 |
| TERRA | opus | Expenses, recognition, cost rates, allocation, unit economics, procurement planning, supply reports; hardening H5 |
| VEGA | opus | Quota engine, capacity reservations, crash recovery, supplier reconciliation; adversarial concurrency, authorization and reliability testing across the whole system |
| LUNA | sonnet | Supply section: overview, suppliers, subscriptions, pools, routing configuration and simulator, renewals, incidents; hardening H8 (web) |
| SOL | sonnet | Usage monitoring, economics, account detail drawer, routing dashboard charts |
| ATLAS | sonnet | Synthetic supplier server, worker wiring, monitoring, seed, e2e, performance, chaos harness, documentation; hardening H9–H12 |

VEGA is new: `.claude/agents/vega.md`, delegated with `model: opus`, ports 4150–4159,
database `muxai_test_vega`, Redis prefix `vega:`.

Memory on this machine is tight. Run at most six engineers at once, one heavy test suite at a
time, and gate runs only while API engineers are idle.

## 2. File ownership added in Phase 2

Phase 1 ownership is unchanged. New paths:

| Path | Owner |
|---|---|
| `packages/contracts/src/supply.ts` | ASTRA |
| `packages/contracts/src/http/supply.ts` | one marked section each: ORION, VEGA, NOVA, TERRA |
| `apps/api/src/domains/supply/supply.module.ts` | ASTRA scaffolds; afterwards each owner edits only its own sub-module file |
| `apps/api/src/domains/supply/inventory/**` | ORION |
| `apps/api/src/domains/supply/capacity/**` | VEGA |
| `apps/api/src/domains/supply/routing/**`, `packages/gateway/src/supply/**` | NOVA |
| `apps/api/src/domains/supply/economics/**`, `packages/billing/src/supply/**` | TERRA |
| `apps/api/src/domains/supply/jobs/<area>/**` | that area's owner |
| `packages/database/prisma/schema/supply-inventory.prisma` | ORION |
| `packages/database/prisma/schema/supply-capacity.prisma` | VEGA |
| `packages/database/prisma/schema/supply-routing.prisma` | NOVA |
| `packages/database/prisma/schema/supply-economics.prisma` | TERRA |
| Additive columns on existing tables | the table's Phase 1 owner |
| `apps/api/test/supply/<area>/**` | that area's owner; `apps/api/test/supply/adversarial/**` VEGA |
| `apps/web/src/app/[locale]/(app)/admin/supply/**` except `usage`, `economics` | LUNA |
| `apps/web/src/app/[locale]/(app)/admin/supply/{usage,economics}/**`, `apps/web/src/features/admin/supply-analytics/**`, `apps/web/messages/*/supply-analytics.json` | SOL |
| `apps/web/src/features/admin/supply/**`, `apps/web/messages/*/supply.json`, `apps/web/src/components/nav.ts` | LUNA |
| `tests/fixtures/synthetic-supplier/**`, `tests/chaos/**`, the six `docs/SUPPLY_*.md` and related documents | ATLAS (content supplied by the area owners in their reports) |
| `docs/COMMERCIAL_READINESS.md`, `docs/SUPPLY_QA_REPORT.md` | ASTRA |

Inside `supply.module.ts` each area is its own Nest module (`SupplyInventoryModule`,
`SupplyCapacityModule`, `SupplyRoutingModule`, `SupplyEconomicsModule`) in its own file, so the
shared file is written once.

## 3. Wave 0 — hour 0 to 1:30 — ASTRA alone

1. Read `CLAUDE.md`, `BUILD_STATE.md`, `docs/SUPPLY_SPEC.md` once in full, and S01–S08.
2. Confirm the session model is Fable; probe `orion` and `vega` (opus) and `luna` (sonnet);
   confirm the subagent model variables are unset.
3. Archive Phase 1 state: copy `BUILD_STATE.md` and `QA_REPORT.md` to
   `docs/history/phase1/`. Rewrite `BUILD_STATE.md` concisely for Phase 2 (new clock, keep
   Environment, deviations and open issues). Keep `QA_REPORT.md`; add a Phase 2 section that
   points to `docs/SUPPLY_QA_REPORT.md`.
4. **Baseline.** With data services running, on the untouched tree: `pnpm typecheck`,
   `pnpm lint`, `pnpm test`, `pnpm build`, `scripts/verify.ps1`, the Playwright suite. Record
   exact counts as the regression baseline (Phase 1 final: contracts 6, ui 13, billing 47,
   gateway 216, web 43, api 729 passed + 1 skipped; Playwright 59 passed, 3 skipped by design).
   Tag the commit `phase1-final`. If the baseline is not green, fix that first.
5. **Upgrade fixture.** Dump the seeded Phase 1 database (`muxai_dev`) to
   `.local/phase1-baseline.dump` with a snapshot of every wallet balance, ledger row count and
   reconciliation result. Every Phase 2 migration is later proven against a restore of it.
6. Write `packages/contracts/src/supply.ts` from S04; scaffold `domains/supply` with four empty
   area modules; create the four schema files with headers; add VEGA to the test-database and
   port conventions; update `CLAUDE.md` commands if needed. Typecheck, lint, test, build green.
   Commit. **Gate S-G1.**

## 4. Wave 1 — hour 1:30 to 6 — vertical slice

Slice script, run by ASTRA by hand at the end:

> An operator creates a supplier with an approved agreement, registers two synthetic
> subscription accounts with credentials and quota definitions, puts them in a pool and
> enables routing. A customer's streaming `POST /v1/chat/completions` is served through the
> pool by the synthetic supplier. Supplier capacity is reserved and settled, the customer is
> charged once, the fixed purchase expense exists exactly once, and the Subscriptions table
> shows the consumption. With the agreement set back to Pending Verification, the same
> request is refused with `no_eligible_route`.

| Engineer | Wave 1 deliverables |
|---|---|
| ORION | `supply-inventory.prisma`; suppliers, agreements with status machine and approval record, plans, accounts with lifecycle, terms, credential vault (reuse the existing AES-GCM vault code), pools and members, quota groups; operator-only APIs; `SupplyDirectoryPort`; first Phase 2 migration including the other three schema files; append-only and CHECK constraints requested by VEGA and TERRA; upgrade proof on the Phase 1 dump |
| VEGA | `supply-capacity.prisma`; quota definitions, fixed, rolling and calendar windows, shared and nested groups, atomic multi-window reserve, settle, release, reconcile; `SupplyCapacityPort`; sweeper; invariants query; Tests 4, 5, 6, 7 as real-PostgreSQL tests with a controlled clock and truly parallel transactions |
| NOVA | `supply_type` and `supplier_id` on providers; source expansion in the catalog; `RouteCandidate.source`; route state keyed by source; agreement gate and new rejection reasons in `selectRoutes`; capacity reservation in admission; per-account credentials; round robin, weighted and priority strategies; `synthetic_subscription` adapter; attempt records carry the account and cost basis |
| ATLAS | Synthetic supplier server per S04 §6 with its control plane; wiring into `start.ps1` for demo mode and into the test harness; seed of synthetic suppliers, agreements, accounts, pools (idempotent, through services) |

Ramp-up when capacity allows (about hour 3): **TERRA** — `supply-economics.prisma`, expenses
recorded once with idempotency, straight-line recognition, cost rates feeding the margin guard,
attempt cost basis in settlement and reports, vectors from S06. **LUNA** — Supply navigation,
Suppliers and agreements, Subscriptions table and forms, Pools.

**Gate S-G2 at hour 6:** slice script passes; Tests 4, 5, 6 green; Phase 1 baseline unchanged;
supply reconciliation and ledger reconciliation both return zero differences.
If S-G2 is not met by hour 9, stop all P1 work until it is.

## 5. Wave 2 — hour 6 to 12 — full subsystem

| Engineer | Deliverables |
|---|---|
| NOVA | All twelve strategies; smart composite with tolerance band; hybrid policies; dedicated modes; policy versions with preview; routing decisions; read-only simulator; health tracking, failure classification, incidents, enforcement holds; Tests 2, 3, 9, 10 |
| VEGA | Supplier-reported snapshots and usage sources with confidence; stale-usage policy; manual reconciliation; supplier-reported exhaustion; crash recovery end to end with NOVA's orchestrator; Tests 8, 13, 14; then the adversarial suite (§7) |
| TERRA | Allocation methods; unit economics per account; margin protection on cost increase; renewals economics; procurement planning and subscription-versus-metered comparison; supply section of financial reports; Tests 11, 12, 15 |
| ORION | CSV import (no secret columns) and non-sensitive export; bulk operations; renewal records and expiration warnings (14, 7, 3, 1 days and expiry, configurable); archive; Test 1 with 50 synthetic subscriptions |
| LUNA | Routing configuration, preview and simulator screens; Renewals; Incidents; Supply overview; bulk actions; fa and en; mobile |
| SOL | Usage monitoring (5 minutes, hour, today, 7 days, month, custom); Economics; account detail drawer; routing dashboard charts; measured versus estimated shown differently |
| ATLAS | Jobs wiring and monitoring for all supply jobs; e2e specs for the Supply section in both languages; performance run with supply routing; chaos harness (kill API mid-stream, kill worker, restart data services) |

**Gate S-G3 at hour 12:** Tests 1–15 green and inspected by ASTRA; Supply UI usable end to end
in both languages.

## 6. Wave 3 — hour 12 to 17 — commercial hardening and documentation

Work `S08-commercial-hardening.md` in priority order with the owners named there. In parallel,
ATLAS assembles the six `docs/SUPPLY_*.md` documents, the supplier onboarding checklist, the
adapter development guide and the integration template from the owners' material, and updates
the README files and API documentation.

**Gate S-G4 at hour 17:** H1 and H2 verified; every other H-item verified or marked with its
real status.

## 7. VEGA's adversarial suite (starts in Wave 2, continues to the freeze)

VEGA does not trust any other engineer's tests. It writes its own, against real PostgreSQL and
the synthetic supplier, and reports defects to ASTRA with a reproduction:

- Capacity never negative and never above the tightest applicable limit under 200 parallel
  reserves across accounts, groups and agreements.
- Every reserve is followed by exactly one of settle, release or reconcile on every path:
  client abort, supplier timeout, mid-stream cut, process kill, database error between the two
  reservations.
- No orphaned customer hold and no orphaned capacity hold after any of the above; both
  reconciliation queries return zero.
- One customer charge per request under failover, retry and duplicate settlement.
- Authorization matrix: every `/api/admin/supply/**` route refuses workspace admins, members,
  resellers and API keys; no customer-facing response leaks supply fields.
- Dedicated capacity cannot be reached from another workspace through any pool, fallback or
  simulator path.
- An enforcement hold cannot be bypassed through another account of the same group or
  agreement.

## 8. Wave 4 — hour 17 to 20 — integration and regression

All engineers fix defects in their own paths. ASTRA runs Test 16 (the full Phase 1 suite and
acceptance A–L where relevant), the upgrade proof on the Phase 1 dump, the performance run at
5, 20 and 50 clients through supply routing, the chaos runs, and a browser pass over the
Supply section. **Feature freeze at hour 20 (S-G5).** Unfinished P1 items are marked Deferred.

## 9. Wave 5 — hour 20 to 24 — ASTRA-led acceptance

ASTRA personally reviews the code for: agreement enforcement, capacity correctness, concurrent
reservations, request distribution, financial accounting, customer billing, subscription
profitability, administrative usability (SPEC §21). It runs Tests 1–16 itself, completes
`docs/SUPPLY_QA_REPORT.md` and `docs/COMMERCIAL_READINESS.md`, updates `QA_REPORT.md`,
`BUILD_STATE.md` and `CLAUDE.md`, and writes the final Persian report with the contents listed
in SPEC §21.

## 10. Rules specific to Phase 2

- Never edit an applied migration. Phase 2 migrations are additive: new tables, nullable or
  defaulted columns, new indexes. Any backfill is idempotent and proven on the Phase 1 dump.
- No existing test is deleted or weakened. If Phase 2 changes behaviour a test asserts, stop
  and bring it to ASTRA.
- `MUXAI_MODE=live` never registers the synthetic supplier.
- No real supplier is contacted. No paid request. Live verification of any provider happens
  only if the owner asks for it in chat, names the providers and gives a budget.
