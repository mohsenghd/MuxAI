# Performance

Two sets of figures from one developer machine: Phase 2, through supply routing, and the Phase 1 load
test. They describe these runs only and say nothing about production capacity.

## Phase 2: through supply routing

Run on 2026-12-23 and 2026-12-24 local time with `tests/perf/run.mjs` (commands in
[tests/perf/README.md](../tests/perf/README.md)). Chat requests for `synthetic-chat-small`, half of them
streamed, each with its wallet hold, routing decision, capacity reservation and settlement. The supplier
is the **synthetic** one, a local test fixture that answers almost at once.

- Machine: Windows 11, Intel i7-13620H (16 logical CPUs), 15.6 GiB of memory, about 4 GiB free. Node
  24.16.0, the embedded PostgreSQL 18 and Garnet. One API process and one worker.
- Build: commit `cd9d8a1`, the same build for all six runs.
- The load generator, the supplier, the database and an idle second stack ran on the same machine.
- A fresh database for each pool size; 30 workspaces, half of the requests to one of them; 60 seconds per
  level. The accounts are copies of one demo account: 32 requests at a time, 100,000 requests an hour.

Times are in milliseconds.

| Pool | Clients | Requests | Errors | Requests/s | Total p50 / p95 / p99 | Streamed total p50 / p95 / p99 | First token p50 / p95 / p99 |
|---|---|---|---|---|---|---|---|
| 1 account | 5 | 2,357 | 0 | 39.2 | 122 / 154 / 176 | 121 / 153 / 193 | 68 / 91 / 115 |
| 1 account | 20 | 2,399 | 0 | 39.8 | 492 / 562 / 608 | 493 / 569 / 656 | 255 / 307 / 347 |
| 1 account | 50 | 2,417 | **4 (0.17 %)** | 39.8 | 1245 / 1380 / 1498 | 1246 / 1376 / 1502 | 858 / 966 / 1053 |
| 10 accounts | 5 | 2,186 | 0 | 36.4 | 130 / 174 / 195 | 131 / 178 / 198 | 74 / 105 / 122 |
| 10 accounts | 20 | 2,346 | 0 | 38.9 | 501 / 603 / 846 | 499 / 631 / 933 | 257 / 356 / 486 |
| 10 accounts | 50 | 2,301 | 0 | 37.8 | 1253 / 1763 / 2199 | 1255 / 1751 / 2158 | 877 / 1162 / 1400 |

"Total" is the request without streaming. "Requests" includes the errors.

After every one of the six runs: no credit held, no capacity reservation `HELD` or `RECONCILE`, and
`ledger`, `procurement`, `capacity` and `inventory` reconciliations all 0. Every successful request had a
capacity reservation; with ten accounts each served a tenth.

**The four errors** were HTTP 503 (`no_eligible_route`) with one account at 50 clients: the account was
skipped for `concurrency`, its limit of 32 requests at a time. Nothing was sent to the supplier and the
holds were released. The API log has a warning for each; no other warning or error in either run.

**Reading the figures**

- Throughput stays at 36 to 40 requests a second from 5 clients upwards, with 1 and with 10 accounts, so
  more clients only wait longer. The supplier's capacity is not what limits it here. Nothing was profiled.
- A served capacity request takes about 122 database queries (held by a test of the gateway; not
  re-measured in these runs). Reducing them is not part of this release.
- One run per cell. The differences between the two pool sizes are not explained and may be noise.

## Soak

30 minutes on 2026-12-23, 5 clients through supply routing (`tests/chaos/soak.mjs --supply`), three
synthetic accounts: 25,880 requests, none refused or failed, p50 86 ms, p95 150 ms, all probes and
reconciliations clean, no warning or error in the logs. Each client paused 250 ms between requests.

| Resident memory, MiB | Start | End | Highest sample |
|---|---|---|---|
| API | 312 | 648 | 717 |
| Worker | 270 | 155 | 270 |

The API's memory more than doubled, mostly early in the run, and ended below its highest sample. One run
of this length does not show whether it grows over days.

## What these figures do not show

- A real supplier or provider: it adds seconds per request and has its own limits.
- Another machine, several API processes or hosts, or a network between the parts.
- Screens and reads during supply load, large answers, a large or old database, a month close meanwhile.
- A maximum: the levels are fixed and the cause of the ceiling was not profiled.

## Phase 1 load test (acceptance test L)

Run on 2026-12-23, before the Supply Orchestrator, with `tests/perf/run.mjs` and the commands in `tests/perf/README.md`, against a local
stack: 30 synthetic workspaces, demo provider only, 20 seconds per level. Machine: 16 logical CPUs,
4.7 GiB of memory free. The load generator ran on the same machine, and the working tree was still
under development.

These numbers describe this run only. They say nothing about production capacity: a real provider
adds seconds per request, and the demo provider adds almost none.

Half of the operations are gateway requests (`muxai-demo-small`, about 60 output tokens, half of
them streamed), half are reads. Half of the gateway requests go to one workspace, to make its
wallet contended. Times are in milliseconds.

| Operation | 5 clients p50 / p95 / p99 | 20 clients | 50 clients |
|---|---|---|---|
| POST /v1/chat/completions | 60 / 89 / 116 | 92 / 852 / 1148 | 449 / 1248 / 1375 |
| POST /v1/chat/completions, streamed (total) | 61 / 93 / 118 | 95 / 899 / 1086 | 462 / 1179 / 1387 |
| Time to first token (streamed) | 31 / 53 / 68 | 47 / 495 / 606 | 303 / 735 / 807 |
| GET /api/me | 7 / 10 / 14 | 8 / 13 / 16 | 122 / 150 / 175 |
| GET /api/billing/wallet | 5 / 8 / 12 | 6 / 11 / 15 | 79 / 106 / 114 |
| GET /api/billing/usage | 5 / 8 / 13 | 7 / 11 / 15 | 80 / 100 / 107 |
| GET /api/billing/transactions | 6 / 9 / 12 | 8 / 14 / 30 | 93 / 117 / 126 |
| GET /api/workspaces/current/api-keys | 5 / 7 / 8 | 6 / 10 / 21 | 78 / 102 / 117 |
| GET web /en/overview | 4 / 6 / 7 | 4 / 5 / 8 | 4 / 6 / 8 |
| GET web /fa/billing | 5 / 7 / 8 | 5 / 6 / 7 | 5 / 6 / 8 |

The web rows time the server's page response only, not rendering in a browser.

| | 5 clients | 20 clients | 50 clients |
|---|---|---|---|
| Requests | 2883 | 2832 | 2933 |
| Errors | 0 | 0 | 0 |
| Requests per second | 143.9 | 140.4 | 143.5 |
| Gateway requests per second | 72.0 | 70.4 | 72.2 |
| Gateway requests completed and settled / sent | 1443 / 1443 | 1420 / 1420 | 1476 / 1476 |
| Credit still held afterwards | 0 | 0 | 0 |
| Ledger reconciliation differences | 0 | 0 | 0 |

Throughput does not rise past 5 clients while gateway latency grows: the single API process is
saturated at about 70 gateway requests per second here. The cause was not profiled. An earlier run on
the same day with 2.3 GiB free fell to 55 gateway requests per second at 50 clients.
