# Load test (acceptance test L)

Run on 2026-12-23 with `tests/perf/run.mjs` and the commands in `tests/perf/README.md`, against a local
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