# Subscription accounting

How the fixed price of supplier capacity is recorded and turned into cost and margin figures.
Money is integer nano-USD (`bigint`); no floating point. Rules and test vectors:
[S06](planning/phase2/S06-subscription-accounting.md). Code: `packages/billing/src/supply` and
`apps/api/src/domains/supply/economics`. No real supplier payment has been recorded.

## The procurement book

- Every payment, fee, tax, refund or supplier credit is one expense entry. Entries are appended,
  never edited (a database trigger refuses). A wrong one is reversed and recorded again; a reversal
  copies date, period and method, so the pair is worth nothing at every date.
- A purchased or renewed term records its expenses in the same transaction, once, by idempotency
  key. Repeating the same request returns the recorded entry.
- Foreign currency: original amount and rate (USD per unit) are stored; the nano-USD figure is
  computed once, rounded half away from zero, re-checked by a database constraint and never follows
  a later rate.
- The customer ledger is neither read nor written by the book. Serving a request books no expense.

## Recognition

`STRAIGHT_LINE` recognizes floor(total x complete days elapsed / days of the service period);
the entries of one period are added up before the division, so tax and fees lose nothing.
`IMMEDIATE` recognizes on the payment date. Recognition equals the total once the period has ended.

`INCREMENTAL_USAGE` is part of no landed cost. Record it only for fees that are invoiced instead of
metered per request.

## Cost rates and the margin guard

A cost rate is the account's **planning rate**: landed term cost divided by the expected usable
units (allowance x target utilization), rounded up, in the dimension the quota is counted in. It
feeds eligibility, ranking and estimates; it is never booked as an expense. For credits, inference
and custom units the operator states the rate. A new version replaces the whole rate card; requests
already served keep their version. A refund or new fee does not change a published rate: publish a
new one.

A source is refused by the margin guard unless every price of the model, after the target margin
(40 % by default), covers the source's rate. Without a rate its cost is unknown and it is not used.

**Demo data.** The demo seed publishes planning rates of 0.10 USD (large model) and 0.01 USD (small)
per 1M tokens, one rate for every token kind. They are not derived from the demo term price: with
the 40 % default target margin, the lowest price of each model (cached input) allows at most
0.12 and 0.012 per 1M.

## Cost of a request

| Supply | Cost of the request |
|---|---|
| Metered | supplier usage at the supplier's price, as in Phase 1 |
| Fixed capacity, all fees zero | exactly 0, also when usage is unknown |
| Fixed capacity, a fee set, usage unknown (or fees unknown) | unknown |
| Fixed capacity, fee set, usage known | the fee |

An attempt the supplier refused before any answer (429 or another definitive error) carries the
estimate the capacity engine books: no fee and no open cost, unless the supplier reports usage for the
failure. This holds for metered and fixed supply. Its tokens count as consumption (in
`consumedTokens`, `ESTIMATED` / LOW, with a planning value and no revenue), so they lower revenue per
1M tokens and take a share of the month's split. A broken-off answer costs what was delivered; silence,
or an error without a usage figure, stays unknown.

`allocated_cost` on a usage attempt is the planning value of what was consumed; without a planning
rate it is null. It is an estimate, not an expense.

## Months, allocation and results

- A period is a UTC month, closed one hour after it ends by `supply.close-periods`, and never
  reopened. A cost recorded later for a closed month goes into the next open one.
- Each account-month is closed in a transaction of its own and committed. After downtime the job closes
  every open month, and an interrupted run goes on where it stopped; two workers are safe. An almost empty
  account-month took about 6 ms here (2,380 in 13.3 s); months with much usage were not measured. The job's
  pg-boss lease is 15 minutes, and what happens when a run outlasts it has not been tested.
- The recognized fixed cost of the month is split over models and customers in proportion to the
  units they consumed; the integer remainder goes to the largest share; each share is capped at its
  planning value. What no usage carries is **unused capacity cost**, shown as its own line and never
  spread over requests. Units that usage cannot show (credits, custom, inference) are split by
  planning value.
- Summary, overview and the financial report put a late cost on the days it belongs to, so for a
  closed month they can differ from the stored allocation until the next close.
- A row per model is labelled `BEFORE_UNUSED_CAPACITY_COST`. An account in several pools is one row
  (`SEVERAL_POOLS`).
- Attributed revenue is paid credit net of refunds. Promotional and subscription usage are shown
  apart. Results and forecasts are separate fields and are never added.

## Capacity in service on the overview

`active`, the capacity totals, the forecast and the pace of consumption on the overview count only
accounts the router can use now: routable state, a paid term running, routing on, an approved agreement
inside its validity range and no open enforcement hold. Every other account that is not archived is listed
in `accounts.notInService` with all its reasons: `AGREEMENT_NOT_APPROVED`, `AGREEMENT_SUSPENDED`,
`AGREEMENT_NOT_VALID_NOW`, `ACCOUNT_STATE`, `NO_CURRENT_TERM`, `ROUTING_OFF`, `ENFORCEMENT_HOLD`. Its
quota is in none of the totals. Recorded cost is unaffected: a bought term costs the same when unused.

## Why economics and the capacity engine can differ

Account economics and the summary carry `capacityComparison` for the same range as their figures.
An attempt can be in several counts; all zero means both sides count the same attempts.

| Field | Meaning |
| --- | --- |
| `unrecordedAttempts` | counted by the engine, no usage record (the process stopped before billing heard of the request). Part of `unknownUsageAttempts`; nothing was charged |
| `unrecordedTokens` | their tokens as the engine measured or estimated them; upper bounds excluded |
| `upperBoundAttempts` | nobody counted: the engine holds the most they may have used, economics less |
| `parkedHolds` | the customer's credit is still held, so revenue may still come |
| `operatorCorrections` | an operator decided the usage in the engine only; billing does not follow |
| `acrossRangeEdge` | counted inside the range by one side and outside it by the other |

A running request can count as unrecorded for a moment between the two settlements. Unrecorded
attempts lower the confidence of the figures. A closed month keeps its split without a flag, and the
overview and procurement plan show only confidence and `unknownUsageAttempts`.

## Two rounding rules, on purpose

The customer ledger keeps its Phase 1 rule: `grossMarginBps` rounds **down**, so a margin is never
overstated, and it is stored per usage record. Supply unit-economics ratios round **half up**, as
the requirement's own example demands (47.83 %, 91.67 %). The same inputs can therefore differ by
one basis point between the two. Changing the stored ledger figure for a cosmetic alignment was
rejected.

## Checks

The procurement reconciliation compares the stored figures with the entries, including the closed
months (`period_allocation`). It is part of `reconcile.ts` and the operator's metrics; see
[operations.md](operations.md#reconciliation). Zero differences is the invariant.
