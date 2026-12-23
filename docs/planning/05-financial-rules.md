# 05 — Financial Rules

Normative for TERRA and for ASTRA's review. Where the SPEC gives a figure, the figure here was
re-derived and matches.

## 1. Units and arithmetic

- Internal accounting currency: USD, stored as integer **nano-USD** (`bigint`, PostgreSQL
  `BIGINT`). 1 USD = 1,000,000,000 nUSD.
- TOMAN amounts are whole integers. IRR is a different currency (1 TOMAN = 10 IRR) and is
  never accepted where TOMAN is expected.
- Exchange rate: integer TOMAN per 1 USD, default 300,000, configurable by the operator.
  Every payment and invoice stores the rate used. Changing the rate never touches history.
- Conversion: `nUSD = floor(toman × 1,000,000,000 / rate)`.
- Unit prices: integer nUSD per 1,000,000 tokens (and per image, per second, per request).
- Request cost: sum the numerators across all dimensions, divide once.
  Customer charge rounds **up** to the next nUSD; supplier cost rounds half up.
- Percentages are basis points (40 % = 4000 bps). No floating point anywhere in money code.

## 2. Ledger

Money moves only as **transfer legs**: `from_account → to_account, amount > 0`. A ledger
transaction is one or more legs written in one database transaction. Because every leg has a
source and a destination, the ledger is balanced by construction.

Account kinds:

| Kind | Scope | May go negative |
|---|---|---|
| `WALLET_AVAILABLE` | workspace | no (CHECK) |
| `WALLET_RESERVED` | workspace | no (CHECK) |
| `EXTERNAL_PAYMENTS` | platform | yes — its negative balance is total deposits |
| `PROMO_FUNDING` | platform | yes — trial and promotional grants issued |
| `REVENUE_USAGE` | platform | — |
| `SUBSCRIPTION_DEFERRED`, `REVENUE_SUBSCRIPTION` | platform | — |
| `BREAKAGE` | platform | — expired credit |
| `ADJUSTMENTS`, `WRITE_OFF` | platform | yes |

Ledger transaction fields: ID, type, workspace, idempotency key (unique), external reference,
related request, related transaction (for reversals), currency snapshot (original amount,
currency, rate) where applicable, actor, audit metadata, timestamp.

Rules:

1. Ledger tables are append-only, enforced by database triggers that reject UPDATE and DELETE.
2. `wallet_balances` (available, reserved per workspace) is a cache updated in the same
   database transaction as the legs, after `SELECT … FOR UPDATE` on that row.
3. Invariant, checked by a reconciliation query in tests and in `verify.ps1`:
   cached balance = Σ legs in − Σ legs out, for every account.
4. A correction is a new transaction with opposite legs referencing the original.
5. Every externally triggered posting has an idempotency key. A repeated call returns the
   original result.

Standard postings:

| Event | Legs |
|---|---|
| Payment approved | `EXTERNAL_PAYMENTS → WALLET_AVAILABLE` |
| Trial or promotional grant | `PROMO_FUNDING → WALLET_AVAILABLE` |
| Reserve | `WALLET_AVAILABLE → WALLET_RESERVED` |
| Settle | `WALLET_RESERVED → REVENUE_USAGE` (charge) and `WALLET_RESERVED → WALLET_AVAILABLE` (remainder) |
| Release | `WALLET_RESERVED → WALLET_AVAILABLE` |
| Reseller transfer | `WALLET_AVAILABLE(reseller) → WALLET_AVAILABLE(customer)` |
| Credit expiry | `WALLET_AVAILABLE → BREAKAGE` |
| Refund | `WALLET_AVAILABLE → EXTERNAL_PAYMENTS` |
| Subscription payment | `EXTERNAL_PAYMENTS → SUBSCRIPTION_DEFERRED` |

## 3. Credit lots

Each credit into a wallet creates a lot: kind (`PAID`, `TRIAL`, `PROMO`), original amount,
remaining, expiry, source transaction. Lots are bookkeeping on top of the ledger.

- Consumption at settlement: earliest expiry first; at equal expiry `TRIAL`, `PROMO`, `PAID`.
- Expiry job posts `WALLET_AVAILABLE → BREAKAGE` for the unreserved remainder of expired lots.
- Reseller transfers draw on `PAID` lots only: transferable = min(available, Σ PAID remaining).
- Reports separate usage funded by paid lots from usage funded by trial or promotional lots.

## 4. Charging sequence (SPEC §11)

1. Authenticate → `Principal`. 2. Permissions. 3. Model access. 4. Rate limits (Redis, atomic).
5. Maximum authorized cost = conservative input estimate × input price + `maxOutputTokens` ×
   output price (+ other dimensions), at the resolved price version.
6. One database transaction: lock wallet row; check spending caps and budgets (workspace,
   member, API key); check available ≥ maximum; move available → reserved; insert reservation
   `HELD` with expiry.
7. Execute upstream. 8. Record usage and attempts.
9. Settle exactly once: lock the reservation row; if not `HELD`, return the stored result.
10. Release the remainder in the same transaction. 11. Store supplier cost and margin on the
    usage record. 12. Reports read from usage records and the ledger.

Reservation states: `HELD → SETTLED | RELEASED | RECONCILE`. `RECONCILE → SETTLED | RELEASED`
by the sweeper or an operator, each as a new posting.

Edge cases:

| Case | Rule |
|---|---|
| Request fails before reaching any provider | Release in full |
| Provider error with no usage reported | Release customer reservation; attempt recorded |
| Stream cut by client or provider after content was sent | Charge known usage: provider-reported if it arrived, otherwise input estimate + counted output, flagged `estimated`; supplier cost `pending` reconciliation |
| Provider timeout after dispatch | `RECONCILE`; hold stays until resolved; never assumed free |
| Usage arrives late | Settle or adjust with a compensating transaction |
| Actual cost above reservation | Charge the reservation, then take the excess from available if present; any uncollectable part goes to `WRITE_OFF` and is flagged. Balance never goes negative |
| Duplicate settle or callback | Idempotent on reservation ID |
| Worker or API crash with `HELD` reservation | Sweeper moves expired holds to `RECONCILE`, or releases if the request record proves nothing was dispatched |
| Failed attempts before a successful failover | Each attempt's supplier cost is recorded; the customer is charged once |

## 5. Usage normalization

Customer charge = Σ over non-overlapping categories of `NormalizedUsage`. Known overlaps the
adapters must remove (verify against current provider documentation):

- OpenAI-style: prompt token total includes cached tokens; completion total includes reasoning.
- Anthropic-style: input tokens exclude cache read and cache creation tokens, reported separately.
- Gemini-style: prompt token count includes cached content; thinking tokens are reported
  separately from candidate tokens.

Reasoning tokens are part of output and are never charged a second time.

## 6. Pricing

- Price resolution for a workspace and model: negotiated workspace price → reseller price list
  (reseller workspace and its customers) → public price. Then volume discount tier.
- Prices are versioned and immutable. A change creates a new version with an effective time.
  Each usage record stores the price version ID and the computed amounts.
- An accepted price is never raised silently: a reservation settles at the version it was
  authorized with.
- Formulas (SPEC §12), in integers:
  - Landed cost = supplier cost + procurement fees
  - Gross profit = net customer revenue − landed cost
  - Gross margin = gross profit ÷ net customer revenue
  - Minimum selling price = `ceil(landed × 10000 ÷ (10000 − target_bps))`
- Margin is not markup. $0.30 at 40 % margin is $0.50 (a 66.7 % markup), not $0.42.
- Margin target: global default with per-model override. A route whose landed unit cost breaks
  the minimum for the customer's price is ineligible; with no eligible route the request fails
  with `no_eligible_route`.

## 7. Budgets, limits, alerts

- Budgets are caps on the single workspace wallet at three scopes: workspace, member, API key.
  Each has limit, consumed and reserved counters updated inside the reservation transaction.
- Allocations never move or create money. Σ of member caps may be shown against the wallet as
  allocated versus unallocated.
- Hard spending caps live in PostgreSQL. Request and token rate limits live in Redis.
- Alerts at 70 %, 90 % and 100 % of balance-derived thresholds, configurable, deduplicated.
  As built (Wave 3): the thresholds are fixed, not configurable. Each fires once per funding cycle
  or budget period; when several are crossed at once only the highest is announced; any new credit
  except a usage refund re-arms the wallet alert.
- As built (Wave 3): a usage refund lowers the consumed budget only while the period of the
  refunded usage is running; a past period is never changed. A request is accepted only if its
  maximum cost fits every budget. A budget can be exceeded only when a provider reports more usage
  than the reserved maximum, and only by requests already accepted. The excess is shown as
  `overLimit`, and new requests are refused until the budget allows them.
- As built (Wave 3): volume discounts use the calendar-month (UTC) wallet spend net of refunds,
  apply to wallet funding only, and are fixed on the reservation when the request is authorized.

## 8. Subscriptions

- Plan: name, monthly price, annual price, included allowance per period (nUSD of usage at
  customer prices), allowed models, rate limits, tools, seat count, renewal rules.
- Subscription: workspace, plan snapshot, interval, start, end, status
  (`PENDING_PAYMENT`, `ACTIVE`, `EXPIRED`, `CANCELLED`).
- Seats belong to the subscription. The allowance meter is keyed by seat and usage period.
  Annual subscriptions have twelve monthly usage periods anchored on the start date.
- Reassigning a seat keeps the current period's consumption.
- Studio usage authorizes against the seat's meter. When it is exhausted the request is
  refused with the reset date. Wallet credit is never consumed for it, and an API key never
  consumes allowance, unless the plan explicitly includes an API credit grant (a `PROMO` lot).
- Revenue: the subscription payment is deferred and recognized straight-line over the service
  period. Included usage adds supplier cost, not revenue.

## 9. Manual payments

`REQUESTED → SUBMITTED (reference, optional proof) → APPROVED | REJECTED`.

- The invoice shows credit amount, tax line (configurable percentage, presentation only),
  total in TOMAN, the rate used, and the USD credit.
- Approval is one transaction: `UPDATE payments SET status='APPROVED' WHERE id=… AND
  status='SUBMITTED'`; if one row changed, post the ledger transaction with idempotency key
  `payment:<id>`; otherwise return the existing outcome. Two concurrent approvals produce one
  credit.
- A bank reference may be used once per payer.
- A `PaymentProvider` interface exists for a future online gateway; only `ManualBankTransfer`
  is implemented.

## 10. Reseller

One level. A customer workspace has at most one parent reseller. A reseller cannot itself have
a parent. Transfers go down only; an operator reversal is the only way back.
Deposits = legs out of `EXTERNAL_PAYMENTS`. Transfers are internal and are not sales.
Resellers see balances and aggregated usage of their customers, never prompts or API keys.

## 11. Reporting definitions

| Measure | Definition |
|---|---|
| Customer deposits | Σ `EXTERNAL_PAYMENTS → WALLET_AVAILABLE` |
| Net service revenue | Σ `→ REVENUE_USAGE` from paid lots + recognized subscription revenue − refunds of usage |
| Supplier cost | Σ attempt supplier costs, with pending reconciliation shown separately |
| Gross profit, gross margin | per §6 |
| Customer credit liability | Σ `WALLET_AVAILABLE` + Σ `WALLET_RESERVED` + unrecognized subscription revenue |

## 12. Test vectors

| Test | Input | Expected |
|---|---|---|
| C | 3,000,000 TOMAN at 300,000 | 10,000,000,000 nUSD = $10.00; second concurrent approval posts nothing |
| D | available 10.00; reserve 3.00; actual 1.25 | available 8.75; reserved 0.00; revenue 1.25 |
| E | available 1.00; two concurrent reserves of 0.80 | exactly one succeeds; available 0.20; never negative |
| G | reseller 100; transfer 30; customer spends 4 | reseller 70; customer 26; total 96; deposits 100; metered revenue 4 |
| J | landed 0.30; target 4000 bps | 300,000,000 × 10000 ÷ 6000 = 500,000,000 nUSD = $0.50 |
| Rounding | 7 input tokens at $0.15 per 1M | 7 × 150,000,000 ÷ 1,000,000 = 1,050 nUSD |
