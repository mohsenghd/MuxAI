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
already served keep their version. A refund or new fee does not change a published rate, also one
published for a later term: publish a new one for that term.

**A rate version belongs to a term.** At any moment the latest publication for the term that covers that
moment is in force. Within a term, what an operator published last wins over the automatic version.

- A rate published for a term that has not begun counts from the start of that term. An earlier
  `validFrom` is refused.
- A rate published for the running term counts from now and **ends when the version of the next term
  begins**. To correct the next term as well, publish a rate for that term.
- A term recorded into a gap prices that gap only, and a published rate prices its own term only: a later
  term that costs something else gets its own version from its start, in the same transaction. Operators
  are told as after a renewal.
- The cost of a term is always the sum of its entries in the expense book, with fees and reversals.
- A rate is refused when it would start inside **another** term that has a recorded cost, for example
  because the next term began meanwhile. The answer names that term: publish the rate for it.
- During a term **without** a recorded cost a rate can be published for a term that is over. It counts from
  now. This is the only way to state a rate during a free term.
- While a month of the account is being closed, publishing waits 5 s and is then refused with
  `SUPPLY_EXPENSES_BUSY`, like any entry.

**A renewal at another price** publishes the derived rates of the account again, in the transaction that
records the term: same allowance, unit and target, cost of the new term, same rounding.

- It counts from the start of the new term, or from now when the term is recorded after it began.
- It happens once per term, also when the request is repeated. It books no expense.
- At the same price, for a term that is already over, or for an account without a rate, nothing is published.
- A rate the operator **stated** stays as it is. The audit log says so (`supply.stated_rate_kept`).
- When no rate follows from the cost (a free term), the derived rates end: the version has a row for model
  `(no rate)` in their place, and the router answers `cost_unknown` for every model without a stated rate.
  Without any stated rate the overview lists `NO_PLANNING_RATE`. The next term with a cost brings the rates
  back.
- The margin breach is announced after the renewal is stored. It is listed once the new term begins.

**Limitation: the old allowance is reused.** The system does not know whether the renewal bought the same
plan for the same time. For a shorter term or a smaller plan the republished rate is too **low**, and the
margin guard lets requests through below the target margin until an operator publishes a correct rate. For
a longer term or a larger plan it is too high.

Operators are therefore told to review after every term at another price. The event is
`supply.rates_after_term`, once per term and outcome: `REPUBLISHED`, `STATED_KEPT` or `NO_RATE`. An account
with derived and stated rates gets two. At the same price there is none. It is sent after the renewal is
stored; a process that stops at that moment sends nothing, and the audit log still has the entry.

A source is refused by the margin guard unless every price of the model, after the target margin
(40 % by default), covers the source's rate. Without a rate its cost is unknown and it is not used.

**Demo data.** The demo seed publishes planning rates of 0.10 USD (large model) and 0.01 USD (small)
per 1M tokens, one rate for every token kind. They are not derived from the demo term price: with
the 40 % default target margin, the lowest price of each model (cached input) allows at most
0.12 and 0.012 per 1M.

## Cost of a request

| Supply                                                     | Cost of the request                                   |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| Metered                                                    | supplier usage at the supplier's price, as in Phase 1 |
| Fixed capacity, all fees zero                              | exactly 0, also when usage is unknown                 |
| Fixed capacity, a fee set, usage unknown (or fees unknown) | unknown                                               |
| Fixed capacity, fee set, usage known                       | the fee                                               |

An attempt the supplier refused before any answer (429 or another definitive error) carries the
estimate the capacity engine books: no fee and no open cost, unless the supplier reports usage for the
failure. This holds for metered and fixed supply. Its tokens count as consumption (in
`consumedTokens`, `ESTIMATED` / LOW, with a planning value and no revenue), so they lower revenue per
1M tokens and take a share of the month's split. A broken-off answer costs what was delivered; silence,
or an error without a usage figure, stays unknown.

`allocated_cost` on a usage attempt is the planning value of what was consumed; without a planning
rate it is null. It is an estimate, not an expense.

## Bundles and metered overflow (Phase 3)

**A bundle is a prepaid purchase that is used up.** Its price is recorded once, as the expenses of a
term whose service period is the validity of the bundle. It does not renew: it is in no list of
renewals and in no renewal budget; the procurement plan advises how many bundles to buy and counts
all that is left as available now, not spread over the validity. A bundle without an expiry date gets the end of
the agreement as its end.

It is **recognized by time**, straight-line like every term, not by consumption:

- The expense then rests on the book alone. By consumption it would rest on usage, which some sellers never
  report and operators correct later, and a closed month cannot be corrected.
- What is not used by the end of the validity is an expense by then, without a special rule.
- The planning rate stays analytic. By consumption it would become the booking rate.
- The price of this choice: a bundle used up early goes on as an expense until its validity ends. The
  exposure view shows both figures, value left at the planning rate and cost not recognized yet.

**Overflow.** Each attempt on a connection with authorized overflow says how it divides:

| Split                   | Supplier cost of the attempt                               | Planning figure  |
| ----------------------- | ---------------------------------------------------------- | ---------------- |
| `NONE`, or nothing said | usual fees                                                 | all of it        |
| `KNOWN`                 | part beyond × metered rate + usual fees of the part inside | part inside only |
| `UNKNOWN`               | none booked; reason `OVERAGE_SPLIT_UNKNOWN`                | none             |

- The metered cost is rounded half up once and stored in `usage_attempts.overflow_cost`, a part of
  `supplier_cost`. The settlement happens once per request, so it is booked once. No expense entry is
  written for it: do **not** record the seller's overflow invoice as `INCREMENTAL_USAGE` as well,
  only what it charges beyond the booked cost.
- `KNOWN` needs a metered limit that was fully consumed when the request settled, no part of that limit held by the
  request itself, and the seller's own usage figure. All of the request was metered then. The capacity engine never divides one request in numbers: a request
  that may be partly inside is `UNKNOWN`.
- `UNKNOWN` has three usual reasons. The seller decides by order of arrival, which MuxAI cannot see:
  1. The request lies on the boundary: the bundle had room for a part of it.
  2. Other requests still held part of the bundle, and it did not fit beside those holds. A lost request that
     waits for reconciliation counts like a hold: until its result is known, what it is counted with is open.
  3. It was sent as one beyond the limit, and the room came later (next window, top-up, rolling use that aged
     out).

  It is also `UNKNOWN` when the seller calls the bundle used up or its validity has ended, when the
  engine's figures are out of date, and when the split does not add up in billing (more beyond than in total, no
  part, no rate).

- **The doubtful part stands in two places until an operator states the cost.** It is taken off the bundle, as far
  as the bundle is not consumed yet, so the bundle never shows more than the seller has left. The worst case of the
  whole request is open on the overflow cap at the same time, so the cap is never understated. This is caution, not
  two costs: neither is an expense. The stated cost closes the amount on the cap; it gives no units back to the
  bundle. A quota figure reported by the seller corrects those.
- `UNKNOWN` shows the most it may have cost as exposure: all of the seller-reported usage at the metered rate,
  or the hold when the usage is an estimate or missing. With neither a rate nor a hold there is no worst case: the
  list shows none, and the exposure view adds 0 and still counts the open request. It is in no
  total. An operator states the real cost in the reconciliation list; the exposure is closed then. The list shows the exposure and the most the
  whole request can have cost (exposure plus the known attempts). A higher figure is refused with 409
  `SUPPLIER_COST_ABOVE_BOUND` until it is repeated with `confirmAboveBound`; the audit log then says
  `aboveBound`. While another attempt of the request has no cost either, or the open split has no metered rate, there
  is no bound, and any figure is taken as stated.
- The capacity engine takes the stated cost in the same transaction. A cost it had metered itself (split
  known there, not in billing) can be corrected once. After that, and while its settlement has not arrived,
  the answer is 409 `OVERFLOW_NOT_OPEN` and nothing changes; `details.supplierCost` is the total that agrees
  with the engine, null = try again later.
- Billing can hold a split for open for which the engine has nothing open on a cap. Either its answer was lost and
  the request turned out to be all prepaid, or the request was admitted as one that cannot overflow and went
  beyond a metered limit all the same. The engine flags that second case itself: `UNKNOWN` with nothing held, and
  all of the use counted on the limit. It is still possible in two ways only: the limit was marked as metered while
  a request without a rate was already on its way, or the request was reserved before the rule below was in force.
  The operator states the cost all the same: it is booked in full as the cost of the request, none of it as overflow, the cap does not move, and the
  audit log names the reservations in `prepaidReservations`.
- **Order for a lost request: first the capacity, then the cost.** While its capacity reservation waits in
  `RECONCILE`, billing refuses a stated cost with 409 `CAPACITY_IN_RECONCILE` (`details.reservationIds`) and books
  nothing. Resolving the reservation (`POST capacity/reservations/:id/resolve`) opens its cost on the cap where
  others have used its room; stated earlier, the cost would be in the books and missing on the cap.
- **A killed process leaves a request that billing never heard of.** There is no usage record, only a parked hold,
  and the capacity engine has the overflow; the request ID connects the two. When an operator decides about the hold,
  billing records the attempts the engine knows, as `UNKNOWN` with the engine's worst case, so the order above holds
  and the stated cost reaches the account and its cap. It is booked once whether the customer is charged (`settle`)
  or gets the hold back (`release`): a supplier cost without a customer charge is still a cost, on a record with the
  outcome `FAILED` and a charge of 0. A release without a cost is always possible and gives the credit back at once;
  the request then waits in the usage list for its supplier cost, unless the engine measured it inside the bundle.
- What a lost request on a HYBRID account means for the requests after it: `NONE` if they fit beside its whole
  estimate, `UNKNOWN` if they use room that only the estimate occupies, `KNOWN` if the bundle is used up whatever the
  lost request did. Meanwhile the bundle can show more used than its allowance.
- A result that arrives after the operator's decision changes neither the cost nor the cap.
- The metered rate is part of the rate card (`overflowUnitCosts`). Where the seller charges on beyond a limit and
  no worst case can be held on a cap, because the rate or the price of a kind of usage is missing, the account
  serves nothing, not even a request that fits (D-P3-18: `overage_uncontrolled`, gap `NO_OVERFLOW_RATE`). An estimate
  that is too low would be enough for a cost that no cap knows.
- **Gross profit while a split is open.** The customer is charged as usual, so the revenue is there at once. The
  supplier cost of the request is not: its usage record has no gross profit, and every report counts only the
  known attempts as its cost. The gross profit of a report is therefore too high by what the operator will state,
  as a rule at most by the open exposure. No exposure is ever deducted. The reports say so: `pendingCostRecords`
  counts these requests, and the margin is null while there is one. The stated cost goes to the day of the request,
  not to the day of the decision. More requests are `UNKNOWN` while a bundle runs out under concurrent load, so
  that is when to read the open exposure beside the gross profit.
- The list of margin breaches judges a HYBRID account whose agreement has an overflow cap at the dearer of
  bundle rate and metered rate per dimension, as the router does (`overflowRate` in the finding).
- A purchase does not state how much a bundle holds. So every new bundle on an account with a rate card
  raises `supply.rates_after_term`, also at the same price: the card is published again from the previous
  allowance, or a stated rate is kept, and an operator corrects it when the size changed.

**What an account can still cost** (`GET accounts/:id/exposure`) keeps four figures apart that must
not be added up: the prepaid rest (analytic, at most the term cost), the overflow cap with spent, held
and open amounts, the open requests of the account, and the seller's balance.

**Balances of sellers** are decimal text per currency from the wire to the screen
(`supply_balance_snapshots`, append-only). Nothing converts them. They are no quota and no expense.

## Three sides of one period (`GET accounts/:id/reconciliation`)

| Side             | Source                                                                         |
| ---------------- | ------------------------------------------------------------------------------ |
| Journal          | ledger postings to usage revenue per request; expense book                     |
| Customer charges | usage records and their attempts                                               |
| Seller           | reported or manually confirmed quota figures; movement of the reported balance |

- Requests are compared one by one, so two mistakes that cancel out in the sum are both listed.
- An open split is no difference in cost: it is zero in the books and on the cap, stands in `openRequests` and
  `openExposure`, and makes the result `INCOMPLETE` (`COST_PENDING`).
- Only a `KNOWN` part is left out of the count for a quota figure. An `UNKNOWN` request counts with all of its
  usage, also after its cost was stated, because nobody stated units. If the seller metered part of it, the seller's
  figure is lower by that part and the row shows a difference.
- A quota figure is compared with the usage records of every account under that quota, from the start of
  its window to the time of the report. A request that ran at that moment can appear as a difference.
  For units with coefficients or model multipliers the count is rounded up per model and customer, the
  capacity engine rounds per attempt: a few units can differ.
- A balance is compared only in USD and only when no money came in between the reports.
- `INCOMPLETE` = nothing differs, but evidence is missing. It is never shown as agreement.

## Months, allocation and results

- A period is a UTC month, closed one hour after it ends by `supply.close-periods`, and never
  reopened. A cost recorded later for a closed month goes into the next open one.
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

## Month close after downtime

`supply.close-periods` runs every hour and closes every month that is due, oldest first per account.

- One transaction per account-month, committed before the next one starts. A run that is interrupted goes
  on where it stopped.
- Two workers are safe: the account is locked, and a month that is already closed is left alone.
- An account whose month cannot be closed is reported and the job fails visibly; the other accounts are
  still closed. The later months of that account wait, and the next run tries again.

Measured on the development machine (PostgreSQL 18, 128 MB shared buffers): 200 accounts with three open
months each, about 490,000 requests in all, statistics up to date.

| Requests in the account-month | Time to close                                            |
| ----------------------------- | -------------------------------------------------------- |
| almost none                   | 6 ms                                                     |
| 200                           | 29 ms on average, 1.0 s at most                          |
| 2,000                         | 0.20 s on average, 0.39 s at most                        |
| 50,000                        | 2.7 s for its usage query; the whole close was not timed |
| 200,000                       | 7.2 s                                                    |

This one transaction may last 5 minutes instead of 15 s. By extrapolation that is several million
requests in one account-month. Only the account's book is locked meanwhile: customers' requests do not
wait, and a new expense, reversal or term of that account waits at most 5 s and is then refused with
`SUPPLY_EXPENSES_BUSY` (409). Nothing was recorded; try again.

The job's pg-boss lease is 15 minutes. The whole run took 37 s, so the lease too is reached only by many
millions of requests in open months together.

**Run `ANALYZE` after a restore or bulk import.** Directly after a bulk load, without statistics, a month
of 2,000 requests took 2.4 s and one of 50,000 took 188 s.

Not measured: a run that outlasts its lease, a cold disk cache, customer traffic at the same time.

## Capacity in service on the overview

`active`, the capacity totals, the forecast and the pace of consumption on the overview count only
accounts the router can use now: routable state, a paid term running, routing on, an approved agreement
inside its validity range, no open enforcement hold, an enabled place in an active pool, a provider
connection that is switched on, and a planning rate for at least one model. Every other account that is not archived is listed
in `accounts.notInService` with all its reasons: `AGREEMENT_NOT_APPROVED`, `AGREEMENT_SUSPENDED`,
`AGREEMENT_NOT_VALID_NOW`, `ACCOUNT_STATE`, `NO_CURRENT_TERM`, `ROUTING_OFF`, `ENFORCEMENT_HOLD`,
`NO_ACTIVE_POOL`, `CONNECTION_DISABLED`, `NO_PLANNING_RATE`. Its
quota is in none of the totals. Recorded cost is unaffected: a bought term costs the same when unused.

A `DEGRADED` account counts only when one of its active pools allows degraded accounts. An account whose
quota ran out or was reset can be listed up to 60 s late, until its stored state follows.
What depends on the single request (model, workspace, a blocked model) is not judged here.

## Why economics and the capacity engine can differ

Account economics and the summary carry `capacityComparison` for the same range as their figures.
An attempt can be in several counts; all zero means both sides count the same attempts.

| Field                 | Meaning                                                                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unrecordedAttempts`  | counted by the engine, no usage record (the process stopped before billing heard of the request). Part of `unknownUsageAttempts`; nothing was charged |
| `unrecordedTokens`    | their tokens as the engine measured or estimated them; upper bounds excluded                                                                          |
| `upperBoundAttempts`  | nobody counted: the engine holds the most they may have used, economics less                                                                          |
| `parkedHolds`         | the customer's credit is still held, so revenue may still come                                                                                        |
| `operatorCorrections` | an operator decided the usage in the engine only; billing does not follow                                                                             |
| `acrossRangeEdge`     | counted inside the range by one side and outside it by the other                                                                                      |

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
months (`period_allocation`), the ledger against each request a supply account served
(`request_revenue`), and metered overflow against its quantities (`overflow_cost`) and against the
capacity engine (`overflow_engine`). It is part of `reconcile.ts` and the operator's metrics; see
[operations.md](operations.md#reconciliation). Zero differences is the invariant.
