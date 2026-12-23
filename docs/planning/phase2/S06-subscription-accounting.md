# S06 — Subscription Cost Accounting

Normative for TERRA and for ASTRA's review. All amounts are integer nano-USD; percentages are
basis points; there is no floating point in any of this.

## 1. Two books that reconcile

- **Customer book** (Phase 1 ledger): deposits, wallets, usage revenue, customer subscription
  revenue. Unchanged.
- **Procurement book** (new): what MuxAI pays suppliers for capacity. Append-only
  `supply_expenses`, in the same style as `provider_credit_entries`. Corrections are reversing
  entries that reference the original.

Supply reports join the two. Neither book writes into the other.

## 2. Expenses

Kinds: `PURCHASE`, `RENEWAL`, `PROCUREMENT_TAX`, `VERIFICATION`, `TRANSFER_FEE`, `OTHER_FEE`,
`INCREMENTAL_USAGE`, `REFUND` (negative), `SUPPLIER_CREDIT` (negative).

Each expense records separately:

| Concept | Field |
|---|---|
| What was paid | original amount, original currency, rate to USD at that time, amount in nUSD |
| When cash left | `paidAt` |
| What it bought | account, term (service period start and end), or agreement |
| How it is expensed | `STRAIGHT_LINE` over the service period, or `IMMEDIATE` |
| Idempotency | unique key (`term:<id>:purchase`, operator-supplied reference, …) |

A fixed expense is written **once**, when the purchase or renewal is recorded. Serving a
request never writes a fixed expense.

Total landed cost of a term = Σ of its expenses (purchase, tax, verification, fees) minus
refunds and credits attributed to it.

## 3. Recognition

Straight-line by day over the service period, exact:

`recognized(asOf) = floor(total × elapsedDays ÷ totalDays)`, with `elapsedDays` clamped to
`0…totalDays`. On the last day it equals the total, so the sum over the period is exact.

Recognition is computed from immutable expense rows at report time. `IMMEDIATE` expenses are
recognized on `paidAt`.

## 4. Request-level cost

For an attempt on a capacity-type source:

- `cost_basis = FIXED_CAPACITY`
- `supplier_cost` = incremental usage fee for that attempt only (usually 0)
- `allocated_cost` = usage × planning rate — **analytic only**, never summed into expenses

The request's stored gross profit keeps its Phase 1 definition (revenue − `supplier_cost`),
so for fixed-capacity requests it is a contribution before fixed capacity cost. Reports label
it that way and show the fixed cost at the account and period level.

**Planning rate** (`SupplyCostRate`, immutable versions): per account and model,

`rate per 1M units = ceil(term landed cost ÷ expected usable units × 1,000,000)`

where expected usable units = allowance for the term × target utilization (bps, configurable
per pool). The rate feeds the margin guard, cost-based ranking and live margin estimates. A
new purchase price, fee or target creates a new version; old attempts keep theirs.

## 5. Period allocation

At period close (and provisionally before), recognized fixed expense of an account is split:

- **Used share** — allocated across models and customers in proportion to consumed units,
  capped at `consumed units × planning rate`.
- **Unused capacity cost** — the rest. It is reported as its own line and is never spread
  over requests.

`Σ allocations + unused capacity cost = recognized expense`, exactly. Integer remainders go to
the largest share (ties: lowest ID). An account with zero usage has zero allocations and its
whole recognized expense is unused capacity cost.

## 6. Attributed revenue

For an account and period: Σ `charged` (net of refunds) of usage records whose serving attempt
used that account. Paid-credit revenue and promotional-credit usage are kept apart as in
Phase 1. Usage funded by a customer's subscription allowance has no incremental revenue; it is
shown as volume, and its value at customer prices as a separate informational figure.

## 7. Unit economics per account

| Measure | Definition |
|---|---|
| Purchase cost | Σ `PURCHASE` and `RENEWAL` |
| Total landed cost | §2 |
| Recognized subscription expense | §3, to the report date |
| Incremental usage expense | Σ `INCREMENTAL_USAGE` + Σ attempt `supplier_cost` |
| Attributed net revenue | §6 |
| Gross profit | attributed net revenue − recognized expense − incremental usage expense |
| Gross margin | gross profit ÷ attributed net revenue; null when revenue is 0 |
| Gross return on procurement cost | gross profit ÷ total landed cost |
| Utilization | consumed ÷ allowance on the term's governing quota |
| Cost per 1M consumed tokens | recognized expense ÷ consumed tokens; null at zero usage |
| Revenue per 1M consumed tokens | attributed revenue ÷ consumed tokens; null at zero usage |
| Break-even revenue | total landed cost |
| Target revenue | `ceil(total landed cost × 10000 ÷ (10000 − target_bps))` |
| Days remaining, estimated unused capacity, projected end-of-period margin | forecasts from the trailing daily average; always labelled as forecasts |

Ratios are integer basis points rounded half up (110 ÷ 230 = 4783 bps). If the Phase 1 margin
function rounds differently, keep one rule for both and state it in the accounting document.

Actual figures and forecasts are different fields and are displayed differently.

## 8. Margin protection

When a cost rate rises (new purchase price, new fee, lower target utilization), every route
and agreement whose effective unit cost now breaks the customer's minimum margin is listed in
`margin/breaches`, a `supply.margin_breach` event is published, and the margin guard excludes
those sources from then on. Nothing already charged changes.

## 9. Renewals and procurement planning

Warnings at 14, 7, 3 and 1 days before expiry and at expiry (configurable). The planning view
shows upcoming renewals, required budget, average daily consumption, projected shortage,
estimated unused capacity, historical profitability, a recommended quantity and a
subscription-versus-metered comparison at the same volume. Recommendations are advisory. The
system never purchases or renews anything.

## 10. Test vectors

| # | Input | Expected |
|---|---|---|
| A1 | purchase 100, other costs 20, attributed revenue 230, fully recognized | landed 120; gross profit 110; margin 4783 bps (47.83 %); return on cost 9167 bps (91.67 %) |
| A2 | landed 120, target 4000 bps | required revenue 200,000,000,000 nUSD = $200 |
| A3 | landed 120 over 30 days | day 10: 40,000,000,000; day 30: 120,000,000,000 |
| A4 | landed 1,200 over 365 days | day 1: 3,287,671,232; day 364: 1,196,712,328,767; day 365: 1,200,000,000,000 |
| A5 | landed 120; term allowance 100,000,000 tokens; target utilization 6000 bps | planning rate 2,000,000,000 nUSD per 1M tokens ($2.00) |
| A6 | recognized 100; three models with equal consumption, each capped above its share | 33,333,333,334 + 33,333,333,333 + 33,333,333,333; unused 0 |
| A7 | zero usage in the period | allocations 0; unused capacity cost = recognized; margin and per-token figures null, no division error |
| A8 | the same purchase recorded twice with the same idempotency key | one expense row |
| A9 | 1,000 requests served by one account | expense rows unchanged; Σ `allocated_cost` reported separately; no fixed expense duplicated |
| A10 | expense in a non-USD currency, rate changed afterwards | the stored nUSD amount is unchanged |
