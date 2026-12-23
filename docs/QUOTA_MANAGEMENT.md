# Quota management

Supplier capacity: limits, windows, reservations. It is never customer money. Rules and test
vectors: [S05](planning/phase2/S05-capacity-rules.md). Code:
`apps/api/src/domains/supply/capacity`. Only the synthetic supplier reports usage; no real
supplier's quota behaviour has been observed.

## Limits

A quota definition belongs to an account, a quota group or an agreement, for all models or a list.

- Units: `REQUESTS`, `TOKENS_TOTAL`, `TOKENS_INPUT`, `TOKENS_OUTPUT`, `INFERENCE_UNITS`, `IMAGES`,
  `AUDIO_MS`, `VIDEO_MS`, `CREDITS`, `CUSTOM` (the last three and inference units need
  coefficients). Model multipliers are allowed. Amounts are integers, rounded up.
- Windows: `FIXED` (length and anchor), `ROLLING` (buckets; a bucket is freed up to one bucket
  late, never early), `CALENDAR` (day, week or month with time zone and anchor day),
  `SUPPLIER_SCHEDULE` (the supplier's reset time).
- How a definition counts cannot be changed: archive it and create another.
- Concurrency limits can be set on an account, a quota group and a pool.
- A capacity account without any definition that measures the request never routes
  (`no_quota_defined`); without a current paid term it is `expired`.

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
before any content counts one request plus the input estimate; a timeout, abort or cut stream
counts the whole hold. A hold that crosses a window boundary is taken off the old window and the
usage counted in the window current at settle.

### Where the engine is stricter than S05

1. Holds crossing a boundary keep limiting the new window until settled.
2. A reservation cannot be marked dispatched once it expired or its scope got an enforcement hold.
3. A closed attempt number cannot be reserved again (409 `CAPACITY_ATTEMPT_REUSED`).
4. Settling an `AUTHENTICATION` or `POLICY_RESTRICTION` failure places the hold itself.
5. A second authentication failure escalates to the narrowest shared scope.
6. Exhaustion without a known reset time blocks for at most one hour; a definition's window reset
   wins.

## The RECONCILE state

The process died or lost the answer after dispatch. The held amount counts as `ESTIMATED`
consumption until a late result or an operator replaces it. See them with
`GET /api/admin/supply/capacity/reservations?state=RECONCILE`; resolve one with
`POST capacity/reservations/:id/resolve` and a reason. The metrics count them.

## Supplier figures and confidence

Sources, strongest first: `SUPPLIER_REPORTED`, `MANUALLY_CONFIRMED` (both confidence CONFIRMED),
`MEASURED` (HIGH), `ESTIMATED` (LOW). A figure made of parts has the weakest of them. An estimate is
never shown as confirmed.

- A supplier report replaces what MuxAI counted up to the report's moment; later usage is added. A
  lower figure is believed only when nothing was counted since. A report never raises the allowance
  above the contract.
- An operator may confirm a figure read at the supplier (`POST accounts/:id/snapshots`, with reason,
  audited).
- Stale data: `REDUCE_WHEN_STALE` (default) keeps a safety margin of 20 % of the allowance;
  `BLOCK_WHEN_STALE` admits nothing.
- A supplier that answers "quota exhausted" blocks that limit until it resets. The account shows
  `QUOTA_EXHAUSTED`; the block, not the label, stops requests.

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
