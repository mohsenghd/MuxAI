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

`PERF_LEVELS` (default `5,20,50`), `PERF_DURATION_SECONDS` (20) and `PERF_WORKSPACES` (30) change the
run. Exit code 1 means a request failed, a wallet or the ledger did not add up, or credit stayed held.
Results of the last recorded run: [docs/performance.md](../../docs/performance.md).
