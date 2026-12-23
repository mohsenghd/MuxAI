# S05 — Quota and Capacity Rules

Normative for VEGA and for ASTRA's review. Supplier capacity is a different resource from
customer money: it has its own tables, its own reservations and its own reconciliation, and it
never touches the customer ledger.

## 1. Principles

1. PostgreSQL is the source of truth for every contractual limit. Redis may hold rotation
   cursors and caches; no capacity decision depends on it.
2. A limit is never exceeded. When information is uncertain, the engine admits less.
3. Every reservation ends in exactly one of `SETTLED`, `RELEASED`, `RECONCILE`.
4. Nothing is hardcoded per supplier. Limits are data.

## 2. Quota definitions

A definition is: scope (`ACCOUNT`, `QUOTA_GROUP`, `AGREEMENT`) and scope ID; unit; optional
model filter (none = all models; a list = a quota shared by those models); window kind and
parameters; allowance (integer); whether supplier synchronization is expected and after how
long it is stale.

| Window kind | Parameters | Reset |
|---|---|---|
| `FIXED` | size, anchor | every `size` from the anchor |
| `ROLLING` | size, bucket (default size ÷ 60, at least 1 second) | continuous; conservative buckets |
| `CALENDAR` | day, week or month; time zone; anchor day | at the calendar boundary in that zone |
| `SUPPLIER_SCHEDULE` | next reset time, set by sync or by an operator | at the given time; if it passes without a new one, the window is stale |

Concurrency is a separate limit per account and per quota group (maximum in-flight requests).

Units map from `NormalizedUsage` by integer coefficients stored on the definition:
`REQUESTS`, `TOKENS_INPUT` (input + cached + cache write), `TOKENS_OUTPUT`, `TOKENS_TOTAL`,
`IMAGES`, `AUDIO_MS`, `VIDEO_MS`, and `INFERENCE_UNITS`, `CREDITS`, `CUSTOM` as
`Σ coefficient × usage dimension ÷ 1,000,000`, rounded up, with optional per-model multipliers.

A request against account A is checked against every definition that applies: A's own, those
of each quota group up the chain, and those of its agreement. Several windows of different
kinds can apply at once; all must admit.

## 3. Window state

Each definition has a current window row: start, end, `consumed`, `reserved`, next reset, last
synchronization, usage source, confidence. A finished window is kept as history; a new row is
created on first use after the boundary. Rolling definitions keep `consumed` in bucket rows.

`available = usable allowance − consumed − reserved`, floored at 0, where the usable
allowance is the allowance reduced by the stale-safety margin when §6 applies.

A rolling bucket counts until all of it has left the window, so the engine can release
capacity up to one bucket late and never early.

## 4. Reserve, settle, release

**Reserve** (one database transaction per attempt):

1. Estimate: requests = 1; tokens = input estimate + maximum output; other dimensions from the
   request.
2. Take the applicable definitions in ascending ID order (a fixed order prevents deadlocks).
3. For each: roll the window if its end has passed; then a single conditional update
   `SET reserved = reserved + n WHERE consumed + reserved + n <= usable_allowance`.
   No row changed means refusal: roll back and return the limiting definition and its reset time.
4. Concurrency: conditional increment of the in-flight counter on the account and its groups.
5. Insert the reservation `HELD` with its per-window amounts and an expiry
   (route total timeout plus a margin). Unique on `(request_id, attempt)`.

**Settle** (idempotent on the reservation; locks the reservation row):

| Attempt result | Capacity effect | Usage event |
|---|---|---|
| Never reached the supplier | release everything | none |
| Success, supplier reported usage in the response | `consumed += actual`, `reserved −= held` | `MEASURED`, confidence `HIGH` |
| Success or partial, no usage reported | `consumed +=` gateway's counted estimate | `ESTIMATED`, confidence `LOW` |
| Failed after reaching the supplier | `consumed +=` 1 request and the input estimate | `ESTIMATED`, confidence `LOW` |
| Supplier says quota exhausted | as above, and the limiting window is marked exhausted until its reset; for a shared scope, the group's window | `SUPPLIER_REPORTED` |
| Authentication failure or policy restriction | as "failed", and an enforcement hold on the account, its quota group and agreement | — |

If actual consumption exceeds what was held, the excess is still recorded: `consumed` may then
exceed the allowance and `available` is 0. Capacity is never shown as negative.

**Release** is idempotent and only valid from `HELD`.

**Sweeper** (job, every minute): a `HELD` reservation past its expiry is released if the
gateway request proves nothing was dispatched (`dispatched_at IS NULL`); otherwise it becomes
`RECONCILE` and its held amounts are converted into `ESTIMATED` consumption. An operator, or a
later supplier report, resolves it with a compensating adjustment.

## 5. Usage sources and source of truth

Strength: `SUPPLIER_REPORTED` > `MANUALLY_CONFIRMED` > `MEASURED` > `ESTIMATED`.

- A supplier report or a manual confirmation for a window replaces the measured figure for
  that window as of the report time. The difference is stored as a `SupplyReconciliation`
  with both values; in-flight reservations stay.
- A report lower than the measured figure is adopted only if it is newer than the last usage
  event counted in that window; otherwise the higher figure stands until the next report.
- The API and UI always carry the source and confidence. An estimate is never displayed or
  exported as confirmed.
- Manual reconciliation needs an operator, a reason and an audit entry.

## 6. Stale or missing information

When a definition expects synchronization and the last one is older than its stale-after
time, or a supplier schedule has passed without a new reset time:

- confidence becomes `LOW`;
- the usable allowance is reduced by the configured safety margin (default 2000 bps);
- if the policy for that definition is `BLOCK_WHEN_STALE`, the source is ineligible with
  reason `quota_stale`.

## 7. Shared limits and enforcement

- Accounts in one quota group draw on one allowance. Adding accounts adds no capacity.
- A supplier-reported exhaustion or restriction on a shared scope applies to every member.
- While an enforcement hold exists on a scope, no member of that scope is eligible. Routing
  may use sources under a different agreement only if the pool's fallback policy allows it.

## 8. Invariants (reconciliation query; run in tests, in `verify.ps1` and after load)

1. For every current window: `reserved = Σ held amounts of HELD reservations on it`.
2. For every account and group: in-flight counter = number of `HELD` reservations.
3. `consumed ≥ 0`, `reserved ≥ 0` (CHECK constraints).
4. Every gateway attempt on a capacity-type source has exactly one capacity reservation, and
   every closed one has a usage event unless it was released.
5. No `HELD` reservation is older than its expiry plus one sweeper interval.

## 9. Test vectors

| # | Setup | Expected |
|---|---|---|
| C1 | Account limit 100 requests per window; 150 parallel reserves of 1 | exactly 100 succeed; available never below 0 |
| C2 | Group limit 1,000 tokens shared by three accounts, each with its own 600-token limit; reserves of 100 spread over the accounts | exactly 10 succeed in total |
| C3 | Rolling 5 minutes, bucket 30 s, allowance 100; 60 consumed at 0:00 | available 40 until 5:30; 100 from 5:30 |
| C4 | Fixed 1 minute anchored on the minute; consumed at 00:00:10 | resets at 00:01:00 |
| C5 | Calendar month in a configured time zone | window ends at 00:00 on the first day of the next month in that zone |
| C6 | Allowance 1,000; measured 300; stale; margin 2000 bps | usable 800; available 500; confidence `LOW` |
| C7 | Process killed after reserve; request has `dispatched_at` | sweeper → `RECONCILE`; held amount counted as `ESTIMATED`; not released |
| C8 | Process killed after reserve; `dispatched_at` is null | sweeper releases |
| C9 | Measured 300; supplier report 450, newer | consumed 450; reconciliation records +150 |
| C10 | Weekly and monthly windows on one account | each resets on its own boundary under a controlled clock |
