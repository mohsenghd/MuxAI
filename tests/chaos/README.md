# Chaos and soak

Each script creates a private database (`muxai_test_<name>`, **dropped and recreated**), builds the
API into `apps/api/dist-ch_<name>`, seeds it, starts its own API and worker on 127.0.0.1, disturbs
them and then runs the invariant probes. It kills only processes it started, by PID. Demo provider
only. The data services must be running (`pnpm services:start`).

| Command                                            | Scenario                                                                  | Time               |
| -------------------------------------------------- | ------------------------------------------------------------------------- | ------------------ |
| `node tests/chaos/kill-api-midstream.mjs`          | (a) API killed during a streamed answer                                   | 1 min              |
| `node tests/chaos/kill-api-midstream.mjs --supply` | (a) through supply routing, with a capacity reservation                   | 2 min              |
| `node tests/chaos/kill-api-before-dispatch.mjs`    | API killed after the capacity reservation, before anything was sent       | 2 min              |
| `node tests/chaos/kill-worker.mjs [--supply]`      | (b) worker killed while a document and expired holds are due              | 1 to 2 min         |
| `node tests/chaos/restart-data.mjs`                | (c) its own PostgreSQL and Garnet (ports 4143, 4144) restarted under load | 2 min              |
| `node tests/chaos/h10-rehearsal.mjs`               | H10: backup, restore and both key rotations, on its own data services     | 2 min              |
| `node tests/chaos/kill-api-idempotency.mjs`        | API killed, then the same `Idempotency-Key` repeated                      | 12 min             |
| `node tests/chaos/soak.mjs --minutes 30`           | soak (H11); `--supply`, `--clients 5`                                     | the minutes plus 1 |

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
after another (`--skip-build` after the first). Times are from runs on the build machine.

- Every gate run: both `kill-api-midstream`, `kill-api-before-dispatch`, `kill-worker` (both forms),
  `restart-data`: about 10 minutes together.
- Before a release, and when backup, keys, idempotency or recovery change: `h10-rehearsal`,
  `kill-api-idempotency`. The latter is slow because `gateway.close-interrupted` only closes a request
  older than a margin of ten minutes that is fixed in the product code.
- Before a release, on a machine with nothing else running: the soak with `--supply` (last run
  2026-12-23, 30 minutes: 25,880 requests, 0 errors, all probes passed).

## Holds after a crash

A killed request that had reached a supplier keeps its customer hold: the sweeper marks it
`RECONCILE` after its lifetime and an operator decides. The scripts record that state, then release
the hold through the operator API, and only then require `reserved = 0`. They shorten the hold
lifetime to 30 s in their own database; the default is 900 s. A request killed before anything was sent
(no dispatch mark) is different: the sweepers release both holds (`kill-api-before-dispatch`).
A capacity reservation in `RECONCILE` is resolved the same way, keeping the estimate.

## Probes

`lib/probes.mjs`, one entry per invariant: customer holds past expiry, wallet reserved, ledger
reconciliation, capacity holds past expiry, open capacity reservations, the four `reconcile.js`
checks, capacity invariants
(`GET /api/admin/supply/capacity/invariants`), procurement reconciliation. A SKIP is never counted
as a pass.
