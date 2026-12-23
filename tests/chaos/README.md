# Chaos and soak

Each script creates a private database (`muxai_test_<name>`, **dropped and recreated**), builds the
API into `apps/api/dist-ch_<name>`, seeds it, starts its own API and worker on 127.0.0.1, disturbs
them and then runs the invariant probes. It kills only processes it started, by PID. Demo provider
only. The data services must be running (`pnpm services:start`).

| Command                                     | Scenario                                                                                     | Time               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------ |
| `node tests/chaos/kill-api-midstream.mjs`   | (a) API killed during a streamed answer                                                      | about 2 min        |
| `node tests/chaos/kill-api-idempotency.mjs` | API killed, then the same `Idempotency-Key` repeated until after `gateway.close-interrupted` | about 12 min       |
| `node tests/chaos/kill-worker.mjs`          | (b) worker killed while a document and an expired hold are due                               | about 2 min        |
| `node tests/chaos/restart-data.mjs`         | (c) PostgreSQL and Garnet restarted under light load; **isolated copy only**                 | about 3 min        |
| `node tests/chaos/soak.mjs --minutes 30`    | soak (H11); `--clients 5`                                                                    | the minutes plus 1 |

Options: `--name chaos`, `--api-port 4148`, `--synthetic-port 4145`, `--skip-build`, `--push` (schema
with `prisma db push`; needed only while the supply tables have no migration).

`kill-api-midstream.mjs --supply` sends the request through supply routing to the synthetic supplier
(a local test fixture, not a real provider), started by the script. It also expects a held capacity
reservation that the capacity sweeper takes over, and shortens that route's timeout to 30 s in its
own database so that this happens within the run.

The last line is `PASS:`, `FAIL:` or `COULD NOT RUN:` (exit 0, 1, 2). Evidence:
`.local/chaos/<scenario>-<time>.md`, process logs in the directory of the same name.

## How long, and what can run in the release gate

No script is part of `pnpm test`, of `scripts/verify.ps1` or of the CI workflow; each is run by
hand. The default `--name chaos` shares one database, build directory and port, so run them one
after another. Times are from runs on the build machine and include the build and the seed.

| Scenario                               | Measured             | In the release gate                                                     |
| -------------------------------------- | -------------------- | ----------------------------------------------------------------------- |
| `kill-api-midstream.mjs` (+`--supply`) | about 2 min each     | yes, every gate run                                                     |
| `kill-worker.mjs`                      | 1.5 min or less      | yes, every gate run                                                     |
| `kill-api-idempotency.mjs`             | 11.5 to 12 min       | when there is time for it; needed when idempotency or recovery changes  |
| `restart-data.mjs`                     | never run (estimate) | only from an isolated copy of the repository with its own data services |
| `soak.mjs --minutes 30`                | never run            | no; a separate run before a release, on a machine with nothing else on  |

The idempotency scenario is slow because `gateway.close-interrupted` only closes a request older
than a margin of ten minutes that is fixed in the product code, and the script waits for the real
job instead of changing it.

## Holds after a crash

A killed request that had reached a supplier keeps its customer hold: the sweeper marks it
`RECONCILE` after its lifetime and an operator decides. The scripts record that state, then release
the hold through the operator API, and only then require `reserved = 0`. They shorten the hold
lifetime to 30 s in their own database; the default is 900 s. A request killed before anything was sent
(no dispatch mark) is different: the sweeper releases its hold. Every current scenario kills after
dispatch, so none of them exercises that path.

## Probes

`lib/probes.mjs`, one entry per invariant: customer holds past expiry, wallet reserved, ledger
reconciliation, capacity holds past expiry, capacity invariants
(`GET /api/admin/supply/capacity/invariants`), procurement reconciliation. A SKIP is never counted
as a pass.
