# Routing engine

Which source serves a request. Code: `packages/gateway/src/supply` (pure rules),
`apps/api/src/domains/gateway/supply` (one planner for requests, simulator and preview) and
`apps/api/src/domains/supply/routing` (policies, decisions, incidents, health). Sources other than
the synthetic supplier are not real; see [SUPPLIER_INTEGRATION.md](SUPPLIER_INTEGRATION.md).

## Order of decisions

1. **Eligibility** first. No strategy, policy or weight makes a refused source usable. Reasons
   include agreement inactive or not covering the request (status, approval record, dates, API or
   Studio use, customer scope, data requirements, capacity sharing, routing strategy), account
   state, expired term, dedicated to another workspace, pool closed or not authorized for the
   workspace, capability, capacity, concurrency, stale or missing quota, enforcement hold, margin
   and unknown cost. The agreement check is repeated immediately before each attempt, and whatever
   cannot be verified is not used.
2. **Within a pool**: the pool's routing strategy orders its accounts. Pools dedicated to the
   workspace come first, then by pool priority.
3. **Between supply types**: the model's hybrid policy orders capacity and metered sources.

Defaults without an active policy: `ROUND_ROBIN` in a pool, `SUBSCRIPTION_PREFERRED` per model.
Capacity sources without a quota definition never route (`no_quota_defined`). Degraded accounts are
used only where the pool allows it. A workspace set to `DEDICATED_ONLY` gets no metered source.

## The twelve strategies

| Strategy | First choice |
|---|---|
| `ROUND_ROBIN` | the next in turn; the second choice rotates too |
| `WEIGHTED` | smooth weighted round robin; weight 0 only when nothing else is left |
| `PRIORITY` | lowest priority number, then higher weight |
| `LEAST_UTILIZATION` | lowest used share of the tightest window |
| `LEAST_ACTIVE` | fewest requests in flight |
| `CAPACITY_AWARE` | most requests like this one still possible |
| `LOWEST_EFFECTIVE_COST` | cheapest predicted cost at the planning rate plus fees |
| `LOWEST_LATENCY` | lowest latency; an unmeasured source goes first |
| `HIGHEST_RELIABILITY` | lowest share of failures (4 virtual successes, so one failure is not 100 %) |
| `EXPIRY_AWARE` | the term that ends soonest |
| `DEDICATED` | only the workspace's own accounts |
| `SMART_COMPOSITE` | weighted score of capacity 30, cost 25, reliability 20, latency 15, expiry 10 (configurable); sources within 5 points of the best take turns |

Unknown figures never look good: unknown utilization counts as full and unknown cost as dearest.
Equal sources take turns. The round-robin position is a Redis counter per set of members.

## Hybrid policies

| Policy | Order |
|---|---|
| `SUBSCRIPTION_PREFERRED` | capacity, then metered (unless fallback is off) |
| `API_PREFERRED` | metered, then capacity (unless fallback is off) |
| `LOWEST_PREDICTED_COST` | cheapest first |
| `HIGHEST_RELIABILITY` | fewest failures first |
| `DEDICATED_ONLY` | only dedicated capacity |
| `BALANCED` | composite score with a tolerance band; within it capacity before metered |

A policy may add limits a source must keep: minimum margin on top of the platform's guard, maximum
error rate (judged from 10 recent attempts), maximum latency, and a capacity reserve per window.

## Policy versions

Policies belong to a pool (scope `POOL`) or a model (scope `MODEL`) and are at
`/api/admin/supply/routing/policies`. A draft can be edited, previewed and discarded; activation
replaces the active version and activated versions cannot be changed (database trigger). To go
back, create a draft with the older content. An agreement that lists permitted strategies excludes
sources whose pool uses another one, the default round robin included; such an activation is
refused (`STRATEGY_NOT_PERMITTED`). Policies are cached for 5 seconds. A policy that cannot be read
fails the request.

## Decisions and simulator

Each request with supply sources stores one decision: what was eligible, why others were refused,
the order and what was tried (`GET routing/decisions`, kept `ROUTING_DECISION_RETENTION_DAYS`, 90 by default, longer while an unresolved
incident names the request). `POST routing/simulate` runs the same planner and reserves, sends and
stores nothing.

## Failure classes and failover

| Class | Effect |
|---|---|
| `TEMPORARY_UPSTREAM`, `NETWORK_TIMEOUT` | may pass; other sources may be tried; a route is not retried after a timeout |
| `QUOTA_EXHAUSTED`, `CAPACITY_UNAVAILABLE`, `SUBSCRIPTION_EXPIRED` | the account (or the group the supplier names) is left out; the customer is told there is no capacity |
| `UNSUPPORTED_MODEL`, `INVALID_CONFIGURATION` | account and model are blocked until the incident is resolved |
| `AUTHENTICATION`, `POLICY_RESTRICTION` | **no failover inside the refused scope**: no other account of the same quota group or agreement is tried, and a durable hold is placed |

A policy restriction holds the account, its quota groups and its agreement. An authentication
failure holds the account; a second one on another account of the same scope, while the first is
unreviewed, holds the shared scope. Holds are lifted only by an operator. Resolving an incident
never lifts a hold or reactivates an account.

Failover happens only before anything was sent to the customer.

## Incidents and health

One open incident per subject and code; it counts repeats. The probe job makes non-billable checks
only where an adapter supports them: three temporary failures (upstream error or timeout) in a row
mark an account DEGRADED, and a later good check undoes only that degradation. A check refused for
authentication or by policy is enforced like a refused request.
