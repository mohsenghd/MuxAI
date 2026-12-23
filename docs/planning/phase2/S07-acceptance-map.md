# S07 — Phase 2 Acceptance Map

`SUPPLY_SPEC.md` §19 tests, who automates each, where it lives, and what ASTRA does itself.
Automated evidence is not acceptance: ASTRA runs each suite and performs the manual check.
Evidence goes to `docs/SUPPLY_QA_REPORT.md` with exact commands, times and counts.

| Test | Automated by | Location | ASTRA's own check |
|---|---|---|---|
| 1 Inventory | ORION | `apps/api/test/supply/inventory` | Create 50 synthetic subscriptions through the UI import and the API; filter, search, check cost records, expiry and each lifecycle transition, including refused ones |
| 2 Distribution | NOVA | `apps/api/test/supply/routing` | Pool of 10 equal accounts, 1,000 sequential requests: 100 each. Repeat with 20 parallel clients and record the spread |
| 3 Weighted | NOVA | same | Weights 50 / 30 / 20, 1,000 sequential requests: 500 / 300 / 200. Under 20 parallel clients each share within 1 percentage point |
| 4 Individual quota | VEGA | `apps/api/test/supply/capacity` | Exhaust one account; confirm the next request goes elsewhere or is refused, and the supplier's own counter never passes its limit |
| 5 Shared quota | VEGA | same | Vector C2 by hand over HTTP; compare with the synthetic supplier's own count |
| 6 Concurrency | VEGA | same and `supply/adversarial` | 200 parallel requests on limited capacity, 20 runs: no negative capacity, one charge per request, both reconciliations zero |
| 7 Window reset | VEGA | same | Controlled clocks on both sides: minute, five-minute, rolling, weekly, monthly |
| 8 Expiration | ORION, VEGA | `supply/inventory`, `supply/capacity` | Expire an account: ineligible at once; its usage, decisions and expenses are still readable |
| 9 Dedicated | NOVA, VEGA | `supply/routing`, `supply/adversarial` | Workspace B cannot reach A's dedicated capacity by API, Studio, fallback or simulator |
| 10 Provider failure | NOVA | `supply/routing` | Fault before first content: fails over, one charge. Fault after content: no replay. Policy restriction: no other account of that group is tried |
| 11 Margin protection | TERRA | `apps/api/test/supply/economics` | Raise a cost rate: breaches listed, sources excluded, past charges unchanged |
| 12 Financial settlement | TERRA | same | Vectors A8 and A9; totals of the procurement book equal the report; customer ledger reconciliation zero |
| 13 Crash recovery | VEGA, ATLAS | `supply/adversarial`, `tests/chaos` | Kill the API process after capacity reservation, restart, run the sweepers: no orphaned hold on either side |
| 14 Stale usage | VEGA | `supply/capacity` | Supplier usage endpoint down: vector C6; the UI marks estimates as estimates |
| 15 Business reporting | TERRA, SOL | `supply/economics`, e2e | Recompute one account's revenue, expense, margin and utilization by hand from the rows and compare with the Economics screen |
| 16 Regression | everyone | existing suites | Full Phase 1 suite at or above the baseline counts, Tests A–L where relevant, upgrade proof on the Phase 1 dump with identical balances |

## Additional gates for the commercial release candidate

| Gate | Evidence |
|---|---|
| Upgrade | Phase 1 dump restored, Phase 2 migrations applied, every wallet balance and ledger row count identical, reconciliation zero |
| Idempotency (H1) | Same `Idempotency-Key` sent twice and concurrently: one charge |
| Upstream pinning (H2) | A host that resolves to a public address at configuration and a private one at connection is refused |
| Chaos | API killed mid-stream, worker killed, PostgreSQL and the Redis-compatible server restarted: all holds resolved, reconciliations zero |
| Performance | 5 / 20 / 50 clients through supply routing against the synthetic supplier: error rate, time to first token, throughput, reconciliations zero |
| Leak check | No supply field in any customer-facing response, export or page |
| Mode | `MUXAI_MODE=live` on an empty database: no synthetic or demo resource exists |

## Evidence rules

Same as Phase 1 (`06-acceptance-map.md`): exact commands, real counts, a test that cannot run
is "Blocked" with the reason, no weakened assertions, no live claim without a live call.
Real supplier integrations are "Implemented but unverified" at best.
