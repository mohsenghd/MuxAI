# Load test (acceptance test L)

`run.mjs` loads a running **developer** stack with the demo provider and then reconciles the ledger.
It refuses a stack without `MUXAI_AGENT`, a database not named `muxai_test_*`, and live mode.

```powershell
node packages/database/scripts/test-db.mjs perf          # prints the database URL
$env:MUXAI_AGENT = 'perf'
$env:DATABASE_URL = '<the URL printed above>'
$env:REDIS_KEY_PREFIX = 'perf:'
powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1 -ApiPort 4145 -WebPort 3125
node tests/perf/run.mjs
powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1
```

### Through supply routing

With `PERF_SUPPLY=1` the chat requests use `synthetic-chat-small`, which only the synthetic
subscription supplier serves (a local test fixture, not a real provider). `start.ps1` starts it in
demo mode and the seed registers its accounts. Give it a port of your own before starting the stack,
for example `$env:SYNTHETIC_SUPPLIER_URL = 'http://127.0.0.1:4145'` (and another API port). The run
then also requires: no capacity reservation left held, a reservation behind every successful request,
and zero differences in all four reconciliations.

```powershell
$env:PERF_SUPPLY = '1'
node tests/perf/run.mjs
```

`PERF_LEVELS` (default `5,20,50`), `PERF_DURATION_SECONDS` (20) and `PERF_WORKSPACES` (30) change the
run. Exit code 1 means a request failed, a wallet or the ledger did not add up, or credit stayed held.
### Pool sizes

`pool.mjs <n>` gives the shared synthetic pool of a running developer stack exactly n identical
accounts: account 1 of the demo data and n-1 copies, set up through the operator API. Use a fresh
database for each size, and remove that instance's `.local\demo-credentials-perf.txt` and
`.local\perf-perf.json`, which belong to the previous one.

```powershell
node tests/perf/pool.mjs 1          # then: run.mjs
node tests/perf/pool.mjs 10         # on a new stack
```

The recorded runs used `PERF_DURATION_SECONDS=60`, `MUXAI_AGENT=perfatlas`, database
`muxai_test_atlas_perf`, ports 4142, 3122 and 4141 (synthetic supplier). Exit code 1 of the one-account
run is the four refusals at 50 clients.

Results of the last recorded run: [docs/performance.md](../../docs/performance.md).
