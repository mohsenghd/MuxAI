# Supply Orchestrator — QA Report (Phase 2)

Owner: ASTRA. Evidence rules are those of `docs/planning/06-acceptance-map.md` and
`docs/planning/phase2/S07-acceptance-map.md`: exact commands, real counts, a test that cannot run
is "Blocked" with the reason, no weakened assertion, no live claim without a live call. Every
supplier integration in this build is synthetic or "Implemented but unverified": no real supplier
and no real AI provider was contacted, and no paid request was made.

Times are UTC on 2026-12-23/24. Phase 2 started at 08:40:44Z.

## 1. Wave 0 — regression baseline (Phase 1 tree, commit d07556f, tag `phase1-final`)

Run by ASTRA at 08:45–08:55Z on the untouched tree, data services running, outputs in
`.local/p2-baseline/`.

| Check | Command | Result |
|---|---|---|
| Typecheck | `pnpm typecheck` | 10 workspace projects, exit 0 |
| Lint | `pnpm lint` | exit 0, no warnings |
| Unit and integration tests | `DATABASE_URL=<fresh muxai_test_astra> REDIS_KEY_PREFIX=astra: pnpm test` | contracts 6, ui 13, billing 47, gateway 216, web 43, api 729 passed + 1 skipped (68 files); 0 failed |
| Build | `pnpm build` | web `next build` and api SWC (208 files), exit 0 |
| Start | `scripts/start.ps1 -SkipInstall` on `muxai_dev` | exit 0, no pending migrations |
| Verify | `scripts/verify.ps1` | 11 passed, 0 failed, 0 skipped |
| End to end | `pnpm --filter @muxai/e2e exec playwright test` | 59 passed, 3 skipped by design, 0 failed |

These counts equal the Phase 1 final counts. They are the floor for Test 16.

## 2. Upgrade fixture

The embedded PostgreSQL binaries contain no `pg_dump`. The fixture is a frozen database copy
`muxai_phase1_baseline` (`CREATE DATABASE … TEMPLATE muxai_dev`, taken at 08:44Z before any
Phase 2 process connected) plus a logical dump of every row and a snapshot
(`.local/phase1-baseline.dump`, `.local/phase1-baseline.snapshot.json`): 55 tables, 833 rows, five
migrations, 5 wallets, 110 ledger transactions, 162 ledger legs summing to 55,226,631,240 nUSD.
Each migration proof clones the frozen copy, applies the Phase 2 migrations and compares the
snapshot (`node .local/phase1-dump.mjs snapshot <db>`).

## 3. Gates

| Gate | Time | Result | Evidence |
|---|---|---|---|
| S-G1 contracts and scaffold | 08:55–09:01Z (H0:20) | Passed | `.local/gates/s-g1/`: typecheck exit 0, lint exit 0, `prisma validate` valid with the four empty supply schema files, tests contracts 6, ui 13, billing 47, gateway 216, web 43, api 729 passed + 1 skipped, build ok. The API boots with `SupplyDomainModule` registered (every API test boots the Nest application). |

## 4. Acceptance tests 1–16

Filled in as each test is run by ASTRA.

## 5. Release-candidate gates (S07)

Upgrade · Idempotency (H1) · Upstream pinning (H2) · Chaos · Performance · Leak check · Mode.
Filled in as each is run.

## 6. Defect log (Phase 2)

| # | Found by | Defect | Fix | Verified |
|---|---|---|---|---|
| P2-1 | ATLAS (git archive copy), confirmed by ASTRA with `git check-ignore -v` | Phase 1 defect: `apps/api/src/common/storage/local-storage.ts` was never in git because the ignore rule `storage/` was not anchored; a fresh clone could not start the API. Phase 1's "start from nothing" check ran in the working tree and could not see it. | `.gitignore` anchored to `/storage/` and `/apps/api/storage/`; file tracked (64bd716). No other ignored source file under apps, packages, tests, infra, scripts. | Tracked file listed by `git ls-files`. A start from a `git archive` copy is added to final acceptance. |

## 7. Changes to existing tests

No Phase 1 test was deleted or weakened. Adaptations:

- `apps/api/test/gateway/operations.test.ts` "labels every live adapter as unverified": the
  list of live kinds was `PROVIDER_KINDS` without `demo`; Phase 2 adds the fixture kind
  `synthetic_subscription`, which is excluded from the live list in the same way, and the test
  now also asserts that this kind is `demo_only`, has no default base URL and no credential
  fields, and that the live list still has its 12 kinds. Every earlier assertion is unchanged.
- `packages/billing/test/money-guard.test.ts` (TERRA): the scan for floating-point money now also
  covers `apps/api/src/domains/supply/economics` and `supply-economics.prisma`. Nothing removed.
- `apps/api/test/billing/harness.ts` (TERRA): `startHarness` takes an optional extension (extra
  modules and fake ports); called without arguments it behaves as before.
