## ATLAS report - Wave 1 phase 1: jobs, Windows scripts, ops, e2e harness, CI, compose

Work completed:
- pg-boss JobRegistry (`apps/api/src/common/jobs`), worker entrypoint, operator system-health endpoint and MetricsCollector.
- scripts/start.ps1, stop.ps1, verify.ps1; e2e harness (smoke only); tests/perf stub; CI file; compose + Dockerfile.
- Fixed a restart bug in infra/local/services.mjs (reused pg client while PostgreSQL was starting).

Tests executed:
- `vitest run test/ops` on muxai_test_atlas: 11/11 pass. Lint clean on own paths. e2e smoke 8/8.
- start/verify/stop on ports 4140/3120 (test DB): verify 9 pass, 0 fail, 2 skip (no migrations, no reconciliation).
- Clean copy in a path with spaces (own data services on 54390/63890): start, verify, stop -Services, three restart cycles, marker row persisted.
- `pnpm --filter @muxai/api typecheck`: 1 error in identity/api-keys/api-key.service.ts (in progress, not mine).

Not tested: PowerShell 7 (not installed), Docker/compose, CI, actual Garnet download (hash check and unpack tested from the local package).

Known limitations:
- Running from a directory junction breaks `next start` (path doubling). A real spaced path works.
- API and web are force-stopped on Windows; only the worker stops gracefully (stop file).
- Dedupe covers queued jobs only, not running or retry-waiting ones.
- Leftover `.data/atlas space test/` (clean-install copy): deletion was blocked by auto mode; needs owner approval.

Integration requirements:
- common.module.ts: replace the JOB_REGISTRY stub with `jobRegistryProvider` from './jobs/index.ts'.
- main.ts: honour API_HOST (default 127.0.0.1) so the compose api service is reachable.
- TERRA: ledger reconciliation query for verify.ps1.
- Phase 2: seed entry `packages/database/seed/run.mjs`, credentials in `.local/demo-credentials.txt`.
