# TERRA — agent log

## TERRA report — Wave 1: ledger, wallet, reservations, pricing v1, manual payments

Status: deliverables 1-8 are in place. One integration test fails with the default database session
because of a timestamp defect in `packages/database/src/index.ts` (ORION's file). It passes when the
session time zone is UTC. See Integration requirements, item 1.

Work completed:

- `packages/billing`: pure bigint math (conversion, tax line, charge, supplier cost, maximum cost,
  landed cost, margin, minimum price, margin guard). A syntax-tree guard test fails on
  number-typed money, `parseFloat`/`Number`/`Math.*`, fractional literals and Float/Decimal columns,
  in `packages/billing/src`, `domains/billing` and `billing.prisma`.
- `billing.prisma` and `domains/billing/sql/01-billing-constraints.sql`: append-only triggers
  (UPDATE, DELETE, TRUNCATE) on ledger and price tables, immutable payment snapshot, CHECKs,
  platform accounts and the default settings row.
- `LedgerService` (sole writer of legs and balances), `CreditService` (credits, grants, lot
  consumption), `ReconciliationService` (7 checks in one SQL snapshot), `PricingService`,
  `BillingService` (BILLING_PORT), `PaymentsService`, `WalletReportsService`,
  `BillingSettingsService`, and every endpoint in the header of `http/billing.ts`.

Behaviour to review:

- `authorize` with the request ID of a finished reservation throws 409 `REQUEST_ID_CONFLICT`. The
  brief says idempotent on `requestId`; that holds only while the hold is open, because returning a
  closed reservation would allow a second, unpaid execution.
- Maximum cost takes all input at the dearest of input / cachedInput / cacheWrite, not the plain
  input price, so cache writes cannot exceed the hold.
- `settle` on `RECONCILE` with no usage record settles (late usage). `settle` after `release` moves
  no money and stores a pending usage record.
- Timeout or abort with no usage, or unknown usage, keeps the hold (`RECONCILE`). A provider error
  with no usage releases the customer and leaves supplier cost pending.
- Uncollectable excess posts `WRITE_OFF -> REVENUE_USAGE`; `Settlement.charged` is what was collected.
- Audit is written inside the financial transaction, so an audit failure rolls the change back. The
  audit port uses its own connection: a failed COMMIT could leave an audit entry with no change.
- MEMBER sees the wallet and own usage/spend only; transactions and payments are ADMIN.
- Chosen defaults: tax 0 bps, margin target 4000 bps (the SPEC example), hold expiry 900 s.

Files modified:

- `packages/billing/{src,test}/**`
- `packages/database/prisma/schema/billing.prisma`
- `packages/contracts/src/http/billing.ts`: added `referenceUsedElsewhere` to `AdminPaymentDto`,
  `MAX_TOPUP_TOMAN` (10^12) and `AdminPaymentsQuery`
- `apps/api/src/domains/billing/**`, `apps/api/test/billing/**`

Dependencies added: none.

Tests executed (exact commands):

- `pnpm --filter @muxai/billing test`
- `pnpm --filter @muxai/billing typecheck`, `pnpm --filter @muxai/api typecheck`
- `pnpm exec eslint packages/billing apps/api/src/domains/billing apps/api/test/billing packages/contracts/src/http/billing.ts`
- `pnpm --filter @muxai/database run validate`
- `node packages/database/scripts/test-db.mjs terra --push`, then
  `DATABASE_URL=<muxai_test_terra> REDIS_KEY_PREFIX=terra: pnpm --filter @muxai/api exec vitest run test/billing`,
  with and without `PGOPTIONS='-c TimeZone=UTC'`

Actual results:

- `packages/billing`: 34 passed. Typecheck (billing, api), lint and validate clean.
- Integration with `PGOPTIONS='-c TimeZone=UTC'`: 48 passed, 0 failed (5 runs, each on a fresh database).
- Integration without it: 47 passed, 1 failed: "customer reports > shows usage and spend...",
  today's `dailySpend` is `0.000000000` instead of `1.250000000` (usage lands on the previous UTC day).
- C, D, E and J pass in both configurations. E: 100 rounds, plus one round with both reserves
  confirmed blocked on the same wallet lock through `pg_stat_activity`; C has the same lock proof.
- Reconciliation returned zero differences at the end of all three integration files, and a test
  proves that it detects a 1 nUSD drift.
- One temporary test (removed) booted the full `AppModule` with ORION's real audit and directory
  and completed create, submit and approve. The production build was not run.

Known limitations:

- API key `spendingLimit` is NOT enforced yet, although the key UI already references it.
  Budgets and caps are Wave 2.
- No sweeper yet: a crash leaves a hold in `HELD`, and nothing resolves `RECONCILE` or pending records.
- Only public prices resolve. The table supports workspace and reseller scopes.
- No proof upload, printable invoice, `PaymentProvider` interface, or HTTP endpoints for prices and
  settings. A rejected payment keeps its bank reference, so the workspace cannot reuse it.

Integration requirements:

1. ORION, high priority, affects every domain. PostgreSQL sessions run in Asia/Tehran, and
   `@prisma/adapter-pg` writes timestamps as UTC text without an offset, so every `timestamptz` is
   stored 3.5 h early. Prisma reads hide it; SQL `now()`, date grouping and DB defaults do not.
   Fix in `createPrismaClient`:
   `new PrismaPg({ connectionString: options.connectionString, max: options.max ?? 20, options: '-c TimeZone=UTC' })`.
   I tested the setting through `PGOPTIONS`, not this exact edit. Rows already written stay shifted;
   recreate the dev database.
2. ORION: copy `sql/01-billing-constraints.sql` verbatim into the first migration. It also inserts
   the platform ledger accounts, without which any payment or settlement fails.
3. NOVA: pass every attempt with `usage` and `landedUnitCosts`; use `emptyUsage('unknown')` when
   usage is unknown; use a server-generated unique `requestId`. If a route has a landed cost in a
   dimension missing from `maxLandedUnitCosts`, treat the route as ineligible.
4. ATLAS: seed with `PricingService.publishPublicPrice` and `PaymentsService` create/submit/approve;
   `verify.ps1` can call `ReconciliationService.findDifferences()`.
5. ASTRA: decide whether to hide the key spending limit in the UI until Wave 2 enforces it. No
   changes needed in ASTRA-owned contract files.

---

## TERRA report — Wave 2: subscriptions, budgets, reseller credit, corrections, reconciliation, pricing, payee details

Schema: `billing.prisma` and `domains/billing/sql/01-billing-constraints.sql` are SETTLED. They need a
second migration; code does not run on a database built from `init` alone.

Work completed:

- Subscriptions and `EntitlementPort`: versioned plans, seats, monthly allowance meter on annual terms,
  renewal, expiry, cancellation, straight-line revenue. The wallet is never touched.
- Budgets (workspace, member) and API key caps inside the reservation transaction.
- Grants, lot expiry to BREAKAGE, reseller transfers, adjustments, reversals, payment and usage refunds.
- Jobs (sweeper 60 s, credit expiry 300 s, subscription lifecycle 300 s) and operator resolution of
  parked holds and pending usage.
- Price scopes (workspace, reseller, public), history, margins, settings, financial summary. Write-offs
  are excluded from revenue and shown separately.
- Pro forma invoice, proof of payment (content-sniffed PDF/PNG/JPEG, 5 MB), `PaymentProvider`.
- Seller and payee settings, audited with old and new values. Null when unset. The details are live
  until the bank reference is submitted, then frozen on the payment by a trigger.

Tests: `apps/api test/billing` 111 passed, 3 consecutive runs on fresh `--push` databases, reconciliation
zero after every file; `packages/billing` 46 passed; `test/scaffold.test.ts` (real AppModule) 5 passed;
temporary worker-role boot with real pg-boss: all three jobs completed (test removed).
Typecheck clean: contracts, billing, api, web. Lint and Prettier clean on TERRA paths.

Decisions:

- Expired holds always go to RECONCILE: billing cannot prove that nothing was dispatched.
- Transfers and reversals move only unspent, unreserved credit. A renewal uses the plan's current version.
- Usage above a hold is charged even if it passes a budget; usage refunds do not lower budget counters.
- Reassigning a seat keeps its meter. `member.removed` frees the seat.
- Refunded promotional credit returns as PROMO expiring in 30 days.
- A PAID adjustment credit counts as paid revenue when spent; use PROMO (the default) for goodwill.

Not implemented: low-balance and threshold alerts, CSV export, volume discount tiers. Upgrading a
populated database from `init` is untested.

## TERRA report — Wave 3 (alerts, exports, reports, discounts, closed wallets)

Work completed:

- Every audit entry inside a billing transaction is written in it. Exports audit before streaming.
- Usage refunds give budget back while the period of the usage runs; `overLimit` on the budget DTO.
- Alerts at 70/90/100 % for wallets and budgets: outbox `billing_alerts`, job `billing.deliver-alerts` (60 s).
- Streamed CSV exports for workspace admins, resellers (linked customers, fewer columns) and operators.
- Financial report by day, model, provider and workspace; summary splits wallet and deferred liability.
- Minimum price check for prices, margins and discounts, with an audited override that needs a note.
- Volume discounts by monthly wallet spend, fixed on the reservation.
- Sweeper asks `GATEWAY_DISPATCH`: unsent requests are released (`UNDISPATCHED`), the rest parked.
- `getWorkspaceCredit`; `workspace.deleted` closes the wallet and ends subscriptions without moving money.

Tests: `test/billing` + scaffold 164 passed, three runs on fresh `--push` databases, and again on a
database built from the three migrations. `packages/billing` 47 passed. Reconciliation zero per file.

Decisions:

- One alert for the highest threshold crossed at once. A usage refund does not re-arm; other new credit does.
- Discounts apply to wallet funding only, by calendar month (UTC), net of refunds.
- A closed wallet refuses holds, top-ups, grants, transfers, approvals and purchases with
  `WORKSPACE_SUSPENDED` and `details.deleted`; settlement and operator corrections still work.

Open: no provider for `ROUTE_COST_PORT` yet, so publication only logs that the minimum price was not
checked (the router still enforces it per request). No customer report by member or API key.

## TERRA report — closeWallet, least privilege, customer reports

Work completed:

- `BillingPort.closeWallet` closes the wallet and writes its audit entry in the caller's transaction.
- `GET /api/billing/wallet` is admin-only. The overview has `wallet: null` for a MEMBER and adds the
  caller's own `budget` and `allowance`. A workspace cap no longer reveals its figures when it refuses.
- Reports under `/api/billing/reports`: usage by day, member, key and model; subscription usage;
  credit allocations (wallet statement from the ledger, member budgets). Members get their own rows.
- Date filters on the usage, transaction and payment lists. CSV for both usage reports and for the
  operator's financial report.
- Financial report: tokens per row, volume totals with active workspaces, liabilities per workspace.
- Route cost port imported from contracts.
- Financial report by `route`. Revenue belongs to the serving route, cost and unknown cost to each
  route that caused it. A row with an unknown cost states no margin (all groupings).
- Amount input (shared schema of contract 0.1.9): every amount a person types accepts one to nine fraction digits and is normalised to
  nine; a tenth digit, a sign or an exponent is refused. A malformed discount tier now answers 400
  (it was 500). Tests: `pricing/amount-input.test.ts`.

Tests: `test/billing` 213 passed on a database built from the migrations, reconciliation zero.
Note for test authors: a volume discount left active raises the minimum public price of every model.
Revenue over the service period and no double count: `reports/customer-reports.test.ts`,
"is earned over the service period, and included usage adds cost but no revenue".

## TERRA report — held requests in the usage list

Work completed:

- `UsageRecordDto.hold` `{ amount, reason, since }`, null for every request without held credit. Filled in
  `GET /api/billing/usage`; the workspace and operator usage CSV gain `held_usd` and `held_reason`.
- Reasons for customers: `outcome_unknown`, `usage_unknown`. The operator's internal reasons stay internal.
- Same marker for allowance-funded requests. No change to `assess()`, no schema change.

Tests: `settlement/held-usage.test.ts`; `test/billing` 219 passed on a migrations database;
`packages/billing` 47 passed. The export batch test now gives its bulk usage rows real reservations.

Open: an expired hold parked by the sweeper has no usage record, so it is in no usage list.

## TERRA report — customer view of held credit

Work completed:

- `GET /api/billing/holds` (`CreditHoldsDto`): every hold awaiting review, also those without a usage
  record (`interrupted`). An admin sees the workspace's, a member those of their own requests. At most
  200 rows with `truncated`; the totals `walletHeld` and `allowanceHeld` cover all of them.
- `UsageRecordDto.reviewed`: an operator decided the charge after the request had ended. Also in the CSV.
- The previous entry's open point is closed.

Tests: `settlement/held-usage.test.ts`; `test/billing` 223 passed on a migrations database;
`packages/billing` 47 passed. The route net needs `GET /api/billing/holds` in its member list (ORION's file).

## TERRA report — feature inventory of SPEC §11–§16 and §18

Read-only; no code changes. Not complete: plan tools are stored but enforced nowhere; no enterprise
contract; IRR is only named, never accepted; alert thresholds are fixed; no alert on a subscription
allowance or before credit expires; only an operator links an existing workspace to a reseller; batch
usage has no price of its own; ledger legs have no currency column (always USD).
Tests run: billing 223, gateway (5 files) 77, limits/identity/studio/route net (6 files) 60,
`packages/billing` 47. All passed.

## TERRA report — plan tools, allowance alerts

Work completed:

- Plan input `tools` accepts only `PLAN_TOOLS`, each once. Unknown stored names are dropped by
  `planToolsOf` in every DTO and in the entitlement. A change makes a new plan version; a running term
  keeps the version it was sold on until the renewed term starts, exactly like `allowedModels`.
- Alerts at 70, 90 and 100 percent of a seat's allowance (`allowance.threshold`), to the holder of the
  seat. Derived from the meter by the existing alert job, without a schema change. Repeats are dropped
  by the unique dedupe key of the notification, also after a restart.

Tests: `test/billing` 229 passed on a migrations database, `packages/billing` 47 passed.

---

# Phase 2 (new instance)

## TERRA report — Phase 2 Wave 1: procurement book, planning rates, fixed-capacity settlement

Work completed:

- `packages/billing/src/supply/`: decimal amount x rate to nano-USD, landed cost, straight-line
  recognition, planning rate, period allocation, ratios. Vectors A1-A7 as unit tests.
- `supply-economics.prisma` + `domains/supply/sql/40-economics.sql`: `supply_expenses`,
  `supply_cost_rates`, `supply_revenue_allocations` (unused until Wave 2); all append-only by trigger.
  `usage_attempts` gains `supply_account_id`, `cost_basis`, `allocated_cost`, `cost_rate_id`.
- `SupplyCostPort`, operator endpoints (`expenses`, `cost-rates`, `accounts/:id/economics`,
  `economics/reconciliation`), procurement reconciliation (`ProcurementReconciliationService`).
- Settlement by cost basis; financial summary, report and its CSV carry `grossProfitBasis`.

Tests: `packages/billing` 71 passed; `test/supply/economics` 32 passed; `test/billing` 229 passed
(same count as before); scaffold + route authorization 14 passed. `--push` database, both
reconciliations zero.

Decisions:

- Payments round half away from zero, once; PostgreSQL re-checks the figure in a CHECK constraint.
- Entries of one service period are added up before the recognition division (per entry, A3 is 1 nUSD short).
- TWO margin rules, open for ASTRA: supply ratios round half up (S06, 4783), `grossMarginBps` of the
  customer ledger still rounds down (it would give 4782). One rule would change stored Phase 1 results.
- INCREMENTAL_USAGE is in no landed cost. Record it only for fees that are not metered per request.
- FIXED_CAPACITY with fees all zero costs exactly 0, also for unknown usage. Fees null, or a fee with
  unknown usage: cost unknown, as for metered supply. No planning rate: only `allocated_cost` is null.
- A cost-rate version is the complete rate card of the account and replaces the earlier one. A refund or
  new fee does not change a published rate: publish a new version.
- A reversal copies date, period and method, so the pair is worth nothing at every date.
- Attributed revenue is paid credit net of refunds; promotional and subscription usage are shown apart.

Open: margin breaches, forecasts, renewals economics, planning, overview, period close, Tests 11, 12, 15
(Wave 2); H5 (Wave 3). Not tested against the real inventory module, only with a fake directory.

## TERRA report — Phase 2 Wave 2: unit economics, period close, margin breaches, planning, overview

Work completed:

- `accounts/:id/economics` complete: targets, utilization, live capacity, per-1M figures, separate `forecast`.
- Months are closed by the job `supply.close-periods` into `supply_revenue_allocations` (idempotent per
  account and month, advisory lock); `accounts/:id/allocations` shows closed or provisional months.
- `margin/breaches` and the event `supply.margin_breach`; `procurement/plan`; `overview`;
  `economics/summary`; `supply` section in the financial report.
- Tests 11 (`margin`, `margin-routing`), 12 (`settlement`), 15 (`reporting`), plus `periods`, `planning`.

Tests: `packages/billing` 78 passed; `test/supply/economics` 50 passed; `test/supply/inventory` 59 passed; `test/billing` 229 passed; each on
a fresh `--push` database.

Decisions:

- A period is a UTC month, closed one hour after it ends, never reopened. A cost recorded later for a closed
  month goes into the next open one. New check `period_allocation` in the procurement reconciliation.
- Summary, overview and financial report accrue a late cost to the days it belongs to, so for a closed
  month they can differ from the stored allocation until the next close.
- `supply_revenue_allocations.unit` is new. Units that usage cannot show (credits, custom, inference units)
  are shared out by planning value.
- An account in several pools is one row (`SEVERAL_POOLS`), not one per pool.
- Billing and supply economics meet only in `domains/billing/supply-ports.ts` (two tokens).
- ExpenseBook takes a per-account advisory lock, so `createdAt` orders entries against closes.

- Requested by SOL: every supply figure with a profit carries `grossProfitBasis` (a model row is
  `BEFORE_UNUSED_CAPACITY_COST`), consumption carries source, confidence and unknown attempts, the server
  owns the per-1M figures, summary totals carry `purchaseCost` and `landedCost` of what was in service.
- Pricing screens: a capacity route has no cost per route; show planning rate plus fees, as a planning figure.

Open: provider of a capacity route (`RouteCost.providerId`), reliability (no read method on the health
port), requests that were refused are not part of the demand. H5 and the billing side of H1 are Wave 3.

## TERRA report — Phase 2 Wave 3: H5, billing side of H1, second factor on money decisions

Work completed:

- H5: `billing_settings` holds the wallet and budget alert percents, the margin warning and the validity of the
  Toman rate; edited and audited through `PATCH /api/admin/billing/settings`. `exchangeRate.stale` in the DTO,
  event `billing.exchange_rate_expiring` from `billing.deliver-alerts`.
- H1: `REQUEST_CHARGE_PORT` (`domains/billing/gateway-ports.ts`): how the original request ended.
- `@RequireSecondFactor()` on payment approval, supplier expenses, their reversal and cost rates.
- `economics/reconciliation` lists `lateCosts`: cost that reached the book after its month was closed.

Decisions:

- A rate nobody ever set or confirmed is stale. A stale rate warns and blocks nothing. Saving the settings form
  with the same rate does not renew it; `confirmExchangeRate: true` does.
- Allowance alerts stay at 70, 90, 100 (the gateway shows the same fixed levels to customers).
- Provider low balance keeps its own threshold per provider (NOVA); no second one here.
- `margin/breaches`: `warnings` are still routed; `breaches` stay exactly what the router refuses.
- A margin finding is announced when a cost rate is published, not when a price or the warning margin changes.

pg warning (overlapping queries, an error in pg 9): Prisma loads two or more included relations in parallel on the
one connection of an interactive transaction. Source: `supply/inventory/accounts.service.ts`, `find(work.tx, id)`.

Tests (fresh `--push` database per group): `test/billing` 240 passed; `test/supply/economics` 53; scaffold + route
authorization 14; `packages/billing` 78. Both reconciliations zero. Typecheck, lint, prisma validate clean.

Open: NOVA has to use `REQUEST_CHARGE_PORT`; nobody turns `supply.margin_breach` into a notification;
reliability in the procurement plan waits for a read method on the health port.

## TERRA report — Phase 2 Wave 3 follow-up: step-up, margin watch, worked example, unknown costs, abandoned holds

Work completed:

- Second factor also on payment refunds, grants, adjustments, reversals, usage refunds and on
  `PATCH billing/settings` when `payee` is in the body. The audit entry carries old and new bank details.
- `supply.margin_breach` is also published after a price, a model margin, the default margin, a volume discount
  or the warning margin changed (`MARGIN_WATCH_PORT`), only for what is newly in breach or warning.
- One query for the cost rates of all candidates: `SupplyCostPort.effectiveUnitCostsOf` (contract 0.2.6).
- Procurement plan shows the measured reliability of each account (`SUPPLY_RELIABILITY_PORT`).
- Account economics: purchase, landed cost, break-even, target revenue, return and cost per 1M are `null`
  without a recorded term. A term that adds up to zero stays `"0"`.
- Holds of requests that were never sent: only the sweep gives them back (`claimUndispatched`, `UNDISPATCHED`).
  `releaseAbandoned` of the first round is removed; its scenario is `test/billing/settlement/undispatched-hold.test.ts`.
- Free text of operators in billing and procurement refuses secrets (`SECRET_NOT_ALLOWED`).

Decisions:

- A future price is compared, and announced, when it is published. A breach that becomes a warning is no news.
- Reliability is information next to the recommendation. No rule turns an error rate into a quantity.
- Upgrade note (for ATLAS): after an upgrade the exchange rate counts as stale, because no confirmation was ever
  stored; operators see a warning, payments keep working, and it ends when an operator confirms or changes the rate.
- Usage route and economics count the same tokens for the same settled attempts. They may differ when: an attempt
  was never counted (the engine adds the most it may have used, economics adds nothing; both show it as unknown);
  a hold is parked in billing (no usage record yet); an operator corrected a capacity reservation (engine only);
  the range cuts between the two write times. Attempts stored before the fix of P2-5 stay unknown in economics.

### Worked example (one synthetic account; all in USD)

`apps/api/test/supply/economics/worked-example.test.ts` builds it and checks both the API and plain SQL.

| Step                                 | Figure                                              | How                                                      | Query |
| ------------------------------------ | --------------------------------------------------- | -------------------------------------------------------- | ----- |
| Purchase, 1 June 2022, 30 days       | 100.00                                              | tax 12.50 and verification 7.50 are entries of their own | 1     |
| Landed cost                          | 120.00                                              | 100 + 12.50 + 7.50                                       | 2     |
| Recognized by 11 June (10 full days) | 40.00                                               | 120 x 10 / 30, whatever was used                         | 3     |
| Planning rate per 1M tokens          | 1.00                                                | 120 / (200M x 60 %)                                      | 4     |
| Request of 60M tokens at 3.00 per 1M | charge 180.00, allocated 60.00, contribution 180.00 | supplier cost of the request 0                           | 5, 6  |
| Request of 30M tokens                | charge 90.00, allocated 30.00, contribution 90.00   | same                                                     | 5, 6  |
| Request of 10M tokens                | charge 30.00, allocated 10.00, contribution 30.00   | same                                                     | 5, 6  |
| Close of June                        | recognized 120.00 = 100.00 used + 20.00 unused      | usage is capped at its planning value                    | 7     |
| Result                               | 300.00 - 120.00 - 0 = 180.00, margin 60 %           | allocated cost is in no sum of expenses                  | 8     |

The queries are in `apps/api/test/supply/economics/worked-example.queries.ts` (read-only connection; `--sql` prints them
with their values). With `DATABASE_URL` set:

    node apps/api/test/supply/economics/worked-example.queries.ts --account "Synthetic shared account 1"
    node apps/api/test/supply/economics/worked-example.queries.ts --account "Synthetic shared account 1" --as-of 2027-01-10T00:00:00Z
    node apps/api/test/supply/economics/worked-example.queries.ts --account "Synthetic shared account 1" --sql

- The table above: run the test on a private test database, then the script there with `--as-of 2022-07-01T01:00:00Z`
  (`--as-of 2022-06-11` for the 40.00).
- The seeded database has other figures: 240.00 for 365 days, planning rates stated by the operator (0.10 and 0.01;
  derived would be 0.15). It has no requests on supply accounts and no closed month: send requests first; query 7 is
  empty until the first close (one hour into the next UTC month). The open month is at `accounts/:id/allocations`.

### Second round: D3, D4, D5

- Free text goes through ORION's shared `OperatorTextPipe`; my own pipe is gone. Plan input stays on `ZodPipe`,
  because the shared rule takes a plan name such as "Basic subscription" for a credential.
- D4, D5: the proof of the second factor is asked for by class. Nothing changes for a user without a factor.

| Class                          | Routes                                                                                                                                                                                                    | Guarded                                                             |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Moves money                    | operator: payment approve and refund, grants, adjustments, reversals, usage refund, both reconciliation decisions, expenses, expense reversal; reseller: transfers; workspace admin: subscribe, renew     | yes                                                                 |
| Changes what is owed or priced | publish and withdraw a price, model margin, volume discounts, create, change and activate a plan, cost rates, settings (payee, exchange rate, tax, default margin)                                        | yes                                                                 |
| Other                          | payment reject, operator and customer cancellation of a subscription, plan off sale, settings `alerts`, `seller`, `reservationTtlSeconds`, customer payment request, proof and submission, budgets, seats | no: it stops, limits or only asks, and stopping has to work at once |

- An unknown settings key asks for the proof; so does any plan status that is not exactly `active: false`.
- Tests: `test/billing/step-up.test.ts` (all tables unchanged after the refusals) and `test/supply/economics/second-factor.test.ts`.

Tests executed (private database `muxai_test_terra`): `test/billing` 250 passed, `test/supply/economics` 66,
`test/supply/inventory` 76, `packages/billing` 78, gateway real-modules and idempotency 40. D4 and D5 green, unchanged.
Reconciliation: zero differences. No schema change, no dependency.

## TERRA report — D9: economics admits what only the capacity engine knows

- Attempts the engine counted without a usage record on that account now count in `unknownUsageAttempts` and lower the
  confidence, on the account, the summary (every grouping) and the overview. Their tokens are in no consumption figure
  and carry no revenue: they are shown apart, as `capacityComparison.unrecordedTokens`.
- `capacityComparison` (account economics and summary, same range as the figures):

| Field                                    | Difference                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| `unrecordedAttempts`, `unrecordedTokens` | counted by the engine, no usage record (D9); upper bounds are not in the tokens |
| `upperBoundAttempts`                     | nobody counted; the engine holds the most the attempt may have used             |
| `parkedHolds`                            | the customer's credit is still held, so revenue may still come                  |
| `operatorCorrections`                    | an operator decided the usage in the engine only                                |
| `acrossRangeEdge`                        | one side counted inside the range, the other outside                            |

- Between the engine's settlement and billing's, a running request counts as unrecorded for a moment. That is true then.
- Not covered: a closed month keeps its split without a flag (it would need a column); `capacityComparison` is not in the
  overview or the procurement plan, where only confidence and `unknownUsageAttempts` tell.
- Economics reads `supply_usage_events` and `supply_capacity_reservations` (read-only SQL). No schema change.
- Refused attempts (429 or another definitive error before any answer) carry the estimate the engine books. They cost no
  fee and leave no cost open, unless the supplier reports usage for the failure. Broken-off answers still cost what was
  delivered; silence, and an error without a usage figure, stay unknown. Same rule for metered and fixed supply.
- Their tokens are capacity consumption: in `consumedTokens`, labelled ESTIMATED / LOW, with a planning value, exactly as
  in the usage route, and without revenue. So they lower revenue per 1M tokens and take a share of a month's split.
- Plan input refuses secrets too, through the shared pipe.
- Tests: `test/supply/economics/capacity-comparison.test.ts`; D9 of `defects.test.ts` unchanged.
- Results: `test/supply/economics` 72 passed, `test/billing` 260, `packages/billing` 78, gateway real-modules, idempotency,
  routing slice and isolation 103. No schema change, no dependency.
- `margin-routing.test.ts` failed whenever a suite that prices the second synthetic model ran before it on the same
  database (a second, correct breach event). It now looks at its own model only.
- Test files share one database. `test/billing/shared-state.ts` puts the billing settings and the volume discounts back
  after a file; the billing harness does it for every suite that uses it. The failures ASTRA saw came from a workspace
  discount of 16.66 % that `minimum-and-discounts.test.ts` left in force: it raises the minimum public price everywhere.

## TERRA report — suites independent of file order; pool deadlock on repeated requests

- Defect found by the combined run: a repeat of a request read its price on a second pool connection while its transaction
  held the wallet (or allowance) lock. With every other connection of the pool (20) waiting for that lock, all of them
  stood still until the 20 s transaction timeout and failed with P2028. `QuoteService.repeated` and
  `PricingService.pricesOf` now use the open transaction. Rule: inside `inTransaction`, only the `tx` may query.
- Tests: `duplicate-requests.test.ts` (wallet) and `subscriptions.test.ts` (allowance) fill the pool while the lock is
  held; both fail without the fix. The older case of 20 whole requests failed in 4 of 25 runs before, in 0 of 25 after;
  it now checks the refusal reasons before the count, so a failure names its cause.
- Combined run (`test/billing test/supply/economics test/supply/inventory test/supply/adversarial/second-factor.test.ts`),
  fresh database each time: 425 passed, twice. Pair orders on one database: all passed.
- A second combined run on the same, not recreated database fails 13 cases in `financial-report`, `planning` and
  `settlement` (economics): most show doubled totals, as they expect exact platform totals and the ledger is append-only.
- `PlanPipe` is gone; plans use the shared `OperatorTextPipe`.

## TERRA report — Test 12 stall, pool of one, capacity in service

- Test 12 did not wait for a lock or a connection. Its clock stood at 2029, so the month-close job also closed every open
  month of every account that earlier files had left: 4,048 short transactions, more than the 30 s limit.
  `settlement`, `worked-example` and `periods` now use dates before all other test data. No figure or timeout changed.
- Cost of the job: 2,380 almost empty account-months of leftover accounts in 13.3 s (5.6 ms each); a second run 2 ms.
  Months with much usage cost more and were not measured. One transaction per month, so an interrupted run goes on where
  it stopped. The pg-boss lease is 15 minutes.
- `test/billing/single-connection.test.ts`: every write route of billing and economics, authorize, repeat, settle and
  release, the month close and the billing jobs, on a pool of ONE connection. It fails with P2028 when the
  `QuoteService.repeated` defect is put back.
- Overview: `active`, `capacity` and the forecast count only accounts in service (`economics/in-service.ts`). The others
  are in `accounts.notInService` with every reason. The pace of consumption is that of the accounts in service.
- `unknownUsageAttempts` in economics includes upper-bound attempts, like the usage report: the greater of the two counts.
- These suites need a fresh database: exact platform totals multiply when they are repeated on append-only data.
- Results, fresh database: `test/billing test/supply/economics` 342 passed, also in shuffled file order (seed 77).
  `test/supply test/billing` 963 passed, 1 failed (`one-figure.test.ts`, expects the old unknown rule). No schema change,
  no dependency.

## TERRA report — month close with usage, expiry test and database size

- Month close grows with the requests of the account-month, about 75 microseconds each: 200 requests 32 ms, 2,000 0.22 s,
  50,000 3.9 s. 200,000 took 15.5 s and failed with P2028: the transaction timeout is 15 s (not 20 s, as reported
  before). Such a month fails at every run until the timeout or the query changes. No figure is wrong.
- Proposed, not applied: a longer timeout for this one transaction (tested with 5 minutes: closed in about 16 s, all 200
  accounts add up to their expenses). Then a faster `AccountUsageService.lines`: `records AS MATERIALIZED` and the
  upper bounds as one join gave equal lines on four accounts and 6.4 s instead of 15.4 s.
- The upper-bound lookup added in the previous task is about 6 s of those 15 s.
- `inventory/expiry.test.ts` does slow down with the database: its first case took 0.7 s alone, 3.5 s after 30 supply files,
  21 s with 600 left accounts and more than 30 s (failed) with 80 more operators. Job time, not a lock. ORION's file.
- `docs/SUBSCRIPTION_ACCOUNTING.md`: section "Month close after downtime". No product change, schema change or dependency.

## TERRA report — P2-11 month close, D16 rates after a renewal, D17 reasons not in service

- P2-11: `AllocationsService.close` may last 300 s (only this transaction). `AccountUsageService.lines` reads each request
  once and joins upper bounds per result line. 200,000 requests in a month: 7.2 s, before 15.5 s and refused. A new
  expense, reversal or term of an account being closed waits 5 s, then 409 `SUPPLY_EXPENSES_BUSY` (before: 19.8 s, then 500).
- `usage-lines.test.ts`: fixture recorded with the query of commit 1560f43, before the change (`RECORD_USAGE_LINES=1`).
  `heavy-month.test.ts`: the close outlasts the default timeout. It does not prove how long a real month takes.
- A first version of the query was quadratic with stale statistics (32 s for 434 attempts); replaced. Without statistics
  50,000 requests still took 188 s: run `ANALYZE` after a restore or import.
- D16: `term-rates.service.ts` publishes derived rates again in the transaction of a new term. Stated rates stay, audit
  entry `supply.stated_rate_kept`. No rate from the cost: a version with the one row `(no rate)`, `cost_unknown`.
  Limit: the old allowance is assumed, so a term of another length needs a new rate from the operator.
- D17: `service-facts.ts`, one read per overview: `NO_ACTIVE_POOL`, `CONNECTION_DISABLED`, `NO_PLANNING_RATE`, by the
  router's conditions. DEGRADED without a pool that allows it is `ACCOUNT_STATE`.
- `settlement.test.ts` moved from 2021 to 2018, figures unchanged: `adversarial/month-close.test.ts` books in 2021 on the
  same database and settlement asserts exact platform totals. It failed whenever it ran second.
- Results, fresh database: economics, billing, inventory, routing slice and six adversarial files, 493 passed, also in
  shuffled order (seed 7). `packages/billing` 78, contracts 6, typecheck and eslint clean. No schema change, no dependency.

## TERRA report — event `supply.rates_after_term`, marker constant (follow-up of D16)

- After the commit of a term at another price: one event per outcome (`REPUBLISHED`, `STATED_KEPT`, `NO_RATE`), sent with the
  margin breach. The commit is checked by transaction id (`pg_xact_status`), as stated rates leave no new row.
- Defect of D16 found and fixed: on a card with derived and stated rates, a free term broke the CHECK on `landed_cost` and
  the renewal failed. The version now has the marker row beside the stated rates, and the derived rates come back later.
- An account with stated rates only compares with the previous term, not with the cost its old rate was stated at.
- Not at-least-once: the event bus is in process. A process that dies between commit and publication sends nothing.
- `SUPPLY_NO_RATE_MODEL_ID` replaces the local literal; `POST cost-rates` refuses it as a model (400).
- Results, fresh database: `test/supply/economics` and `test/billing/single-connection.test.ts` 101 passed.

## TERRA report — D21 to D24, rates and terms

- Rule (ASTRA): a rate version belongs to a term; the latest publication for the term that covers a moment is in force.
- D21: a manual publication takes the lock of the book first and reads the time after it. It can answer 409
  `SUPPLY_EXPENSES_BUSY`.
- D22: a manual rate for a term to come starts with that term; an earlier `validFrom` is refused (400, `termStartsAt`).
- D23: a term recorded into a gap gives later terms at another cost their own version, once, in the same transaction.
- D24: the announcement asks `pg_xact_status` in short queries with a growing pause (20 ms to 2 s), for 15 minutes at most,
  and holds neither a connection nor the lock. Stopping waits about 6 s at most and logs account, term and version.
- Tests: `economics/rates-and-terms.test.ts`; its case for D24 fails with the former way of waiting.
- `adversarial/renewals.test.ts:119` expects the rate for the next term to be in force before that term. That
  contradicts the rule; VEGA's file, reported.
- Results, fresh database: economics, single-connection, planning-rates, in-service and month-close 119 passed. An earlier
  run beside a heavy run of another agent had a 30 s timeout in `periods.test.ts`, and the tests after it failed with it.
  `renewals.test.ts`: 9 of 10 in each of 5 runs, only line 119 as above. Typecheck and eslint clean.

## TERRA report — D30 to D32, rates by term completed

- D30: publishing a rate by hand also gives later terms at another cost their own version, once, in its transaction.
- D31: the landed cost of a term comes from the expense book everywhere, no longer from `supply_terms.landed_cost`.
- D32: a rate that would start inside another term with a recorded cost is refused (400 `VALIDATION_ERROR`, `field`,
  `termId`, `termStartsAt`), judged after the wait for the lock. Inside a term without a cost it is allowed.
- `adversarial/rates-by-term.test.ts` 18 of 18. `renewals.test.ts`, "the renewal first" of D21, is red by D32: it
  publishes for the finished term. VEGA adapts it.
- Not told: a card with stated rates only, published after a dearer later term was recorded, goes on into that term.
- Results, fresh database: 289 passed, 1 failed (that case): economics, single-connection, inventory and six adversarial files.
- The gate stopped at `packages/billing/test/money-guard.test.ts`: `Math.max` and `Math.min` on times in `economics/**`.
  Rewritten without `Math`. Lesson: the `packages/billing` suite is part of every hand-back that touches `economics/**`.

## TERRA report — holds that wait for an operator are announced (contract 0.2.13)

- `billing.sweep-reservations` ends every run with `WaitingHoldsAlertService.announce`: one count of reservations in
  RECONCILE outside any transaction, event `holds.waiting_for_operator` (`customer`) when there are any. Also after a
  failed sweep. A failure of the count or the publication is a warning only.
- The time of parking is not stored. `oldestSince` is the earlier of the hold's expiry and its usage record: exact for an
  unknown outcome, for a hold parked by the sweep the expiry (up to one run early, more after a worker outage).
- Tests written, NOT run (machine reserved): `billing/alerts/waiting-holds.test.ts`. Typecheck and eslint clean.
- D35: the announcement counts what the two reconciliation lists show, holds and usage without a hold, by the same
  conditions (`billing/waiting.ts`), in one snapshot. A hold released without a supplier cost moves to the usage list and
  still counts. The first version was run by ASTRA (commit 1f0c060); this change is typechecked and linted, NOT run.

## Phase 3 Wave 1 — bundles, capped overflow, three-way reconciliation, cost exposure (2026-12-24)

- Model: Opus 5.6 (`claude-opus-5-6`). Not committed.
- Bundle: one PURCHASE in the expense book, recognized straight-line over its validity, never renewed. Overflow of a
  HYBRID connection: metered cost per attempt, posted once at settlement; an unknown split stays open with an exposure
  and is closed by the operator's figure, which the capacity engine receives in the same transaction.
- New: `packages/billing/src/supply/{overflow,balance}.ts`, `economics/{balance-port,seller-balances.service,
cost-exposure.service,three-way.service}.ts`, `test/supply/economics/bundle-overflow.test.ts`; schema in migration
  `20261224003850_phase3_supply_connections`. Rules: `docs/SUBSCRIPTION_ACCOUNTING.md`.
- Run: billing package 90 of 90; `test/supply/economics test/billing` 402 of 402 on a fresh database (schema pushed);
  `bundle-overflow` + `economics/second-factor` 30 of 30 on the real migrations. ESLint clean.
- NOT run: billing against VEGA's real `resolveOverflow` (my tests use a double), the full gate, web.
- Open: the engine refuses `resolveOverflow` with 409 when its split is not UNKNOWN; if billing alone calls the split
  unknown, the operator cannot state the cost. Nobody calls `SUPPLY_BALANCE_PORT.record` yet.

## Phase 3 Wave 1, follow-ups (2026-12-24)

- Both reconciliation lists carry `overflowExposure` and `supplierCostBound`; a stated cost above the bound answers 409
  `SUPPLIER_COST_ABOVE_BOUND` until it is repeated with `confirmAboveBound` (`billing/charging/cost-bound.ts`).
- Margin breaches judge HYBRID accounts with an overflow cap at the dearer of bundle and metered rate, as the router.
- Every new bundle raises `supply.rates_after_term`, also at the same price: its size is not part of the purchase.
- Run on the real migrations: economics + billing 410 of 410 (fresh database); planning-rates, waiting-holds and
  real-modules 31 of 31; billing package 90 of 90; `pnpm typecheck` and ESLint clean. NOT run: web tests, full gate.

## Phase 3 Wave 1, billing against the real capacity engine (2026-12-24)

- `test/supply/economics/engine-overflow.test.ts` (10 cases): `startSupplyHarness({ realEngine: true })`. The suite with
  the double stays: it makes the engine fail and writes rows that disagree, which the real one never does.
- Billing presents `OVERFLOW_NOT_OPEN` with the total that agrees with the engine (null = settlement still to come). An
  open attempt that did not serve keeps what the engine metered for it; before, it was corrected to zero.
- `SupplyBalancePort.latest(ids, { transaction })`.
- Run on the real migrations, fresh database: economics + billing 421 of 421; billing package 90 of 90.

## Phase 3, overflows billing holds open and the engine does not (2026-12-24)

- Product defect, fixed: an engine row closed as NONE by the sweep, or no row at all, made a parked cost unresolvable
  (409 or 404). The stated cost is now booked in full, none of it as overflow, with `prepaidReservations` in the audit.
- `test/supply/open-overflows.ts` closes what a suite leaves open; used by both of my overflow suites. Still to call it:
  `routing/contracted` (NOVA), `adversarial/{open-split,overflow-money,seller-stop}` (VEGA).
- One fresh database, in order: economics 152 of 152, routing 183 of 183, capacity 268 of 268, adversarial 504 of 505
  (`addresses`, not billing), billing 268 of 274 (its waiting-holds, from VEGA's leftovers). After closing the 162 open
  requests with the helper, both waiting-holds files: 13 of 13. Billing package 90 of 90.

## Phase 3, unknown splits after D-P3-17: comment and document (2026-12-24)

- `docs/SUBSCRIPTION_ACCOUNTING.md`: when a split is `KNOWN` or `UNKNOWN`, the doubtful part on the bundle and on the cap
  at once, gross profit while a split is open, open splits in the three-way comparison. `reservations.service.ts`:
  comments only.
- Read, not run: a settlement `UNKNOWN` with `heldCost` 0 and no engine row is `PENDING` and can be closed by the operator.
- Open: without a rate and a hold the exposure is 0 and so is the bound, so every stated cost above the known attempts
  asks for `confirmAboveBound`, with a message about "rates on file" that do not exist.
- Run: billing package and ESLint, see the report. API suites NOT run (VEGA had the machine).

## Phase 3, no worst case without a metered rate (2026-12-24)

- `charging/cost-bound.ts`: an open split without `overflowUnitCosts` has no `supplierCostBound`; without a hold it has
  no `overflowExposure` in the lists either. Closes the open point of the entry above. No field changed its type.
- `engine-overflow.test.ts`: `unpriced()` goes the way that is still possible after D-P3-18 (the limit is marked as
  metered while the request runs). Two new cases: no rate = any stated cost is taken; rate on file and worst case 0 =
  still 409 above it. `open-overflows.ts` confirms its figure, because a worst case can be zero.
- `docs/SUBSCRIPTION_ACCOUNTING.md`: D-P3-18, requests in RECONCILE, no worst case without a rate.
- Run on the real migrations, fresh database, against VEGA's engine as of 10:13: `engine-overflow` 16 of 16,
  `bundle-overflow` 37 of 37; billing package 90 of 90. NOT run: every other API file, web, full gate.

## Phase 3, first the capacity, then the cost (2026-12-24)

- Billing refuses a stated cost with 409 `CAPACITY_IN_RECONCILE` (`details.reservationIds`) while the capacity
  reservation of an open attempt is in `RECONCILE`; nothing is booked or audited. Both reconciliation routes. State and
  split are read in one statement. A hold may still be released without a cost.
- `engine-overflow.test.ts`: the "closed as prepaid by the sweep" cases first settle the capacity (operator or late
  result). New: refusal with and without an engine row; a lost request whose room others used is carried by the cap.
- `open-overflows.ts` resolves the capacity first and fails when anything is left open.
- Run, fresh database, real migrations: `engine-overflow` 21 of 21, `bundle-overflow` 37 of 37; billing package 90 of 90;
  API typecheck and ESLint clean. NOT run: every other API file, web, full gate.

## Phase 3, three defects around a stated cost (found by VEGA, 2026-12-24)

- Killed process: a hold without a usage record gets the attempts the capacity engine knows for the request ID
  (`lostOverflows`), so the order, the bound, the account and the cap apply. A release with a cost, or with an open
  overflow, writes a record (`FAILED`, charge 0); without a cost it waits in the usage list.
- The capacity reservations are locked in ID order before their state is read; a late result waits for the decision.
- A reservation still `HELD` without an overflow row answers `OVERFLOW_NOT_OPEN`, as one with a row.
- `open-overflows.ts` closes the leftovers of killed requests too.
- Run, fresh database, real migrations: `engine-overflow` 29 of 29, `bundle-overflow` 37 of 37, `capacity-comparison` 7 of
  7, billing `held-usage`, `refused-attempt`, `corrections`, `financial-report` 43 of 43; billing package 90 of 90; API
  typecheck and ESLint clean. NOT run: VEGA's files, web, full gate.
