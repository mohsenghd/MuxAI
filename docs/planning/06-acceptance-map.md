# 06 — Acceptance Map

Each SPEC §22 test, who automates it, where it lives, and what ASTRA does personally.
Automated evidence alone is not acceptance: ASTRA runs the suite and performs the manual check.

| Test | Automated by | Location | ASTRA's own check |
|---|---|---|---|
| A Startup | ATLAS | `scripts/verify.ps1`, `tests/e2e/startup` | Run `start.ps1` from a clean configuration, sign in, `stop.ps1`, `start.ps1` again; compare wallet balances and ledger row counts before and after |
| B Isolation | ORION (API), SOL (files, retrieval), TERRA (usage, reports) | `apps/api/test/isolation` | With workspace A's session and key, request B's members, keys, usage, files, conversations, invoices, exports by ID; every one must be denied or empty |
| C Funding | TERRA | `apps/api/test/billing/funding` | Approve the same payment from two parallel requests; read the ledger rows; confirm one credit of exactly 10,000,000,000 nano-USD |
| D Settlement | TERRA | `apps/api/test/billing/settlement` | Read the legs: 3.00 to reserved, 1.25 to revenue, 1.75 back; available 8.75; reserved 0 |
| E Concurrency | TERRA | `apps/api/test/billing/concurrency` | Run it repeatedly (at least 50 iterations); never two authorizations; never a negative balance |
| F Subscriptions | TERRA, SOL | `apps/api/test/billing/subscriptions` | Exhaust a seat's allowance in chat and confirm the wallet did not move; advance the clock past a monthly boundary on an annual plan; reassign a seat and confirm consumption carries over |
| G Reseller | TERRA, ORION | `apps/api/test/billing/reseller` | 100 → transfer 30 → spend 4: balances 70 / 26, total 96, deposits report 100, metered revenue 4 |
| H Gateway | NOVA | `packages/gateway/test`, `apps/api/test/gateway` | Watch a stream in a terminal; trigger an upstream failure before first content (must fail over) and after (must not replay); compare usage record, charge and ledger for one request |
| I Rate limits | NOVA, TERRA (spending caps) | `apps/api/test/limits` | Use a fake clock for the 5-minute and 7-day windows; hit one limit with two keys at once; revoke a key mid-test |
| J Pricing | TERRA | `packages/billing/test/pricing` | 0.30 at 40 % → 0.50; change a price, then confirm an older usage record still shows its original price version and amount |
| K Browser | ATLAS (suite), LUNA and SOL (fixes) | `tests/e2e` | Look at every screenshot in both languages and at mobile width; check the console log; file visible defects |
| L Performance | ATLAS | `tests/perf` | Run 5, 20, 50 clients against the demo provider with 30+ workspaces; after each run, execute the ledger reconciliation query and require zero differences |

## Evidence rules

- Record the exact command, the time, and pass/fail counts in `QA_REPORT.md`.
- A test that cannot run is "Blocked" with the reason. It is never reported as passed.
- A removed or weakened assertion must be justified in `QA_REPORT.md`.
- Live provider behaviour is "Implemented but unverified" unless an authorized live request
  succeeded. No paid request without the owner's permission.
- Local performance numbers describe this machine only; do not extrapolate production capacity.
