# Quota management

Supplier capacity: limits, windows, reservations. It is never customer money. Rules and test
vectors: [S05](planning/phase2/S05-capacity-rules.md). Code:
`apps/api/src/domains/supply/capacity`. Only the synthetic supplier reports usage; no real
supplier's quota or balance behaviour has been observed.

## Limits

A quota definition belongs to an account, a quota group or an agreement, for all models or a list.

- Units: `REQUESTS`, `TOKENS_TOTAL`, `TOKENS_INPUT`, `TOKENS_OUTPUT`, `INFERENCE_UNITS`, `IMAGES`,
  `AUDIO_MS`, `VIDEO_MS`, `CREDITS`, `CUSTOM` (the last three and inference units need
  coefficients). Model multipliers are allowed. Amounts are integers, rounded up.
- Windows: `FIXED` (length and anchor), `ROLLING` (buckets; a bucket is freed up to one bucket
  late, never early), `CALENDAR` (day, week or month with time zone and anchor day),
  `SUPPLIER_SCHEDULE` (the supplier's reset time).
- How a definition counts cannot be changed: archive it and create another.
- Concurrency limits can be set on an account, a quota group and a pool. A request over one is refused
  with `concurrency`; a pool limit counts the requests that come through that pool.
- A capacity account without any definition that measures the request never routes
  (`no_quota_defined`); without a current paid term it is `expired`.

## Changing limits

Creating, editing and archiving a definition, confirming a figure, resolving a reservation and lifting
a hold need a fresh second factor from users who have one; placing a hold does not.

- A new definition starts with what its scope has already used, so archiving a limit and creating it
  again does not forget usage.
- A definition the supplier has declared used up cannot be archived until its reset (409
  `LIMIT_EXHAUSTED`, with the time).

## Reservations

```
reserve -> HELD -> settle  -> SETTLED
                -> release -> RELEASED     nothing reached the supplier
                -> sweeper -> RELEASED     expired, never dispatched
                           -> RECONCILE    expired after dispatch; the hold counts as an estimate
RECONCILE -> late settle or operator -> SETTLED or RELEASED, once
```

One reservation per request and attempt. It expires after the route's total timeout plus one
minute. Every transition is one database transaction with a fixed lock order, so a crash leaves the
old state or the new one. A reservation is marked dispatched immediately before the adapter call;
an unmarked one proves nothing was sent.

What a closed attempt counts: reported usage always wins. Without it, a definitive supplier error
before any content counts one request plus the input estimate. Broken-off streams (contract 0.2.7):

| Who ended the stream after content | The limit is booked | The customer pays |
| --- | --- | --- |
| the supplier | the gateway's count of what was produced | what was delivered |
| the customer left, the gateway's timeout ended it, or nobody counted | the whole hold, as an `ESTIMATED` upper bound, until a supplier report or an operator corrects it | what was delivered |

So an aborted stream books its `max_tokens` against the limit. A hold that crosses a window boundary is taken off the old window and the
usage counted in the window current at settle.

### Where a metered overflow is possible

On a limit that the seller charges beyond (hybrid), an attempt's split is `KNOWN` only when nothing
open can still change it (D-P3-17):

- Certainly prepaid is what fits beside the holds of other requests.
- Metered and `KNOWN` needs a limit that is fully consumed, a measured usage and figures that are
  not stale.
- In between, or when the request was sent beyond a limit that got new room before the result was
  booked (next window, top-up, rolling use aged out), or an attempt admitted without overflow used
  more than its estimate, the split is `UNKNOWN`: the worst case stays open on the cap until an
  operator states the seller's cost. The doubtful part is counted on the bundle as well, so the
  prepaid amount never shows more room than the seller has.

So under concurrent load more requests are `UNKNOWN` as a bundle runs out; this is by design. A late
result after an operator's decision changes nothing.

No metered overflow without a computable worst case (D-P3-18). Where the seller charges on beyond a
limit (a definition marked `overflowMetered`, or a `HYBRID` account with a cap and no documented
hard stop) and the metered rate, or a price for a kind of usage the request bills, is missing, the
account serves nothing: every reservation is refused with `overage_uncontrolled`, also one that
would fit, and activation, switching routing or the connection on and the Service tab report the gap
`NO_OVERFLOW_RATE`. A confirmed seller stop does not override it. A metered limit of a group takes
the bundle-only accounts of that group out of service until a worst case can be held. The remedy is
the overflow rate in **Set planning rate** (`POST cost-rates`, `overflowUnitCosts`), or, where the
seller really stops at the limit, to archive the definition and add it again unmarked.

### Where the engine is stricter than S05

1. Holds crossing a boundary keep limiting the new window until settled.
2. A reservation cannot be marked dispatched once it expired, its scope got an enforcement hold, its
   agreement is no longer approved or its account is out of service.
3. A closed attempt number cannot be reserved again (409 `CAPACITY_ATTEMPT_REUSED`).
4. Settling an `AUTHENTICATION` or `POLICY_RESTRICTION` failure places the hold itself.
5. A second authentication failure escalates to the narrowest shared scope.
6. Exhaustion without a known reset time blocks for at most one hour; a definition's window reset
   wins.

All six were confirmed in review.

## Reserves

The account reserve of a routing policy and the pool's `capacityReserveBps` are promises kept by the
capacity engine on locked counters, so requests made at the same moment cannot eat into them. A
request that would is refused with `account_reserve`; the reserve is never turned into overflow. A
workspace for which the account is dedicated is exempt from the account's own reserve, not from the
pool's.

## Stops that arrive late

A request is checked once more when it is marked dispatched, after the hold and before the call. It
is not sent when meanwhile: the hold expired; a hold was placed on the account, group or agreement;
the agreement is no longer approved; routing was switched off or the account left a sending state;
the account became dedicated to another workspace; the pool was paused, the member switched off or
removed, or the workspace or model taken off the pool; the connection or the mapped model was
switched off; a seller-stop confirmation the admission relied on was withdrawn or ran out; or the
seller reported money after an operator had confirmed there was none.

A stop made after that mark does not recall the request. Measured on the build machine (VEGA's
run as recorded by the lead, not a guarantee), the time from hold to mark was 14 to 24 ms with 1 client, 92 to 154 ms median with 20,
484 to 842 ms median with 60, and 1286 ms at the longest.

## The RECONCILE state

The process died or lost the answer after dispatch. The held amount counts as `ESTIMATED`
consumption until a late result or an operator replaces it. See them with
`GET /api/admin/supply/capacity/reservations?state=RECONCILE`; resolve one with
`POST capacity/reservations/:id/resolve`, a reason and one outcome:

| Outcome         | Meaning                                                                       |
| --------------- | ----------------------------------------------------------------------------- |
| `NOT_SENT`      | the supplier shows that the request never arrived: the estimate is taken back |
| `KEEP_ESTIMATE` | nothing better will be known: the figure stays an estimate                    |
| `CONFIRM_USAGE` | figures read at the supplier replace it                                       |

Only an attempt in `RECONCILE` can be resolved (409 `CAPACITY_NOT_IN_RECONCILE`), and the decision is
audited. It moves no customer money. The metrics count the waiting ones.

On a metered limit the estimate of a lost request counts as open, like a hold: later requests are
`NONE` if they fit beside the whole estimate, `UNKNOWN` if they use room that only the estimate
occupies, and `KNOWN` if the bundle is used up whatever the lost request did. The bundle can show
more used than its allowance meanwhile. This ends with the late result, the resolution above, a
newer usage figure from the seller or a new window. Requests already `UNKNOWN` stay so until the
operator states each cost from the seller's bill.

For a lost request on a hybrid account, resolve the capacity reservation **first**, then state the
cost in billing.
Until then a cost stated for the request's unknown split, on either reconciliation route (usage or
held request), answers 409 `CAPACITY_IN_RECONCILE` (details `reservationIds`) and books nothing. A
held request can still be released without a cost, so the customer's money never waits for it. The
reservations are resolved under **Incidents**, list **Attempts awaiting reconciliation**, button
**Resolve**. The reconciliation list does not show in advance that a request waits for its capacity.

## Supplier figures and confidence

Sources, strongest first: `SUPPLIER_REPORTED`, `MANUALLY_CONFIRMED` (both confidence CONFIRMED),
`MEASURED` (HIGH), `ESTIMATED` (LOW). A figure made of parts has the weakest of them. An estimate is
never shown as confirmed.

- A supplier report replaces what MuxAI counted up to the report's moment; later usage is added. A
  lower figure is believed only when nothing was counted since. A report never raises the allowance
  above the contract. A report no newer than the last one taken changes nothing.
- A bundle that does not renew is stricter: a supplier report never lowers its count. Only an
  operator's dated confirmation can, and only when nothing was counted since its date. A report that
  is not taken is recorded as `KEPT_HIGHER`.
- The worker job `supply.quota-sync` (every 60 s) asks for reports for the limits that expect them, once
  the last report has used up half of its freshness period; for a shared limit it tries up to three
  members until one answers. An account under an enforcement hold is not called. A supplier that does
  not answer leaves the limit to go stale.
- A supplier whose profile documents no free usage call is never asked for usage: its figures stay
  estimated, or are confirmed by an operator.
- An operator may confirm a figure read at the supplier (`POST accounts/:id/snapshots`, with reason,
  audited).
- Stale data: `REDUCE_WHEN_STALE` (default) keeps a safety margin of 20 % of the allowance;
  `BLOCK_WHEN_STALE` admits nothing.
- A supplier that answers "quota exhausted" blocks that limit until it resets.
- `QUOTA_EXHAUSTED` is a display state only; the engine's stored block decides. It is shown on accounts
  in service when a limit that stops every request is used up (not for one model's or for image quota),
  and taken back by the next sweep after the reset (`SUPPLY_SWEEP_INTERVAL_SECONDS`), unless a hold
  exists or there is no current term.

## Where a figure came from

Every window carries the time of the last figure from outside (`lastSyncAt`) and who gave it
(`lastSyncSource`: `SUPPLIER_REPORTED` or `MANUALLY_CONFIRMED`; both empty when there was none). Its
`consumed` includes what MuxAI counted after that moment, and `usageSource` is about that total.
There is no separate figure for the part counted since.

## Differences

Each figure from outside that is not equal to MuxAI's count is written as a reconciliation record:
both figures, the one that now counts, whether it was taken, and whether they are further apart than
the limit's `reportToleranceBps` (default 100, which is 1 %). For a supplier report beyond the
tolerance, operators are told with `supply.usage_difference`. While the reports keep disagreeing
and keep being refused, they are told once for that run of disagreement, not with every report. A
manual confirmation raises nothing: the operator has just seen both figures.

## Seller balances

A balance is money at the seller, not a quota: it is never turned into allowance.

- The worker job `supply.balance-sync` (every 600 s, worker process only) asks for the balance of
  every account in use. It skips an account under an enforcement hold, and only a profile with a
  documented free `GET` for the balance gives an answer. One account that fails does not stop the
  others.
- An operator may set a threshold per account and currency (`PUT accounts/:id/balance-thresholds`).
  `supply.balance_low` is raised once when the reported balance falls below it, and again only after
  it has been above it. It stops nothing. A currency the seller did not report is unknown, not zero.

## Holds by enforcement

`GET holds`, `POST holds` (operator hold), `POST holds/:id/lift` with a reason. While a hold exists
no member of its scope is used.

## Invariants

`GET /api/admin/supply/capacity/invariants` and `reconcile.ts capacity` recompute the counters from
the reservations. No rows is correct.

## Watching it

The usage screen and `GET usage?from&to&groupBy`, `GET accounts/:id/quota`, and the metrics
(admitting accounts, fullest window, open holds, sweeper lag). In nested quota groups usage appears
in each group, so group rows can add up to more than the total.
