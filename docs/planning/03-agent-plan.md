# 03 — Agent Plan

How ASTRA runs the team. Hours are measured from the recorded start time in `BUILD_STATE.md`.

## 1. Operating model

- ASTRA (main session, Fable) owns the clock, contracts, shared root files, integration,
  review and acceptance. It does not implement features.
- Six named engineers implement. Each has a definition in `.claude/agents/` with a fixed model.
- All work happens in one working tree. Conflicts are prevented by path ownership (§2) and the
  shared-tree rules in `CLAUDE.md`, not by branches.
- ASTRA is the only committer. It commits after each verified integration point.

### Delegation rules

1. `Agent` tool, `subagent_type` = `orion|nova|terra|luna|sol|atlas`, explicit `model` =
   `opus` for ORION, NOVA, TERRA and `sonnet` for LUNA, SOL, ATLAS. Every call.
2. A task brief contains: goal, SPEC sections to read, files in scope, interfaces to build
   against, done criteria, tests to run. It does not contain the spec text.
3. Follow-up work for the same engineer goes through `SendMessage` to the existing agent.
   Start a new instance only when the old one is out of context, and tell the new one to read
   its log in `docs/agent-logs/`.
4. Record every launch and its agent ID in `BUILD_STATE.md` "Active agents".
5. Start with four engineers. Go to six when the scaffold is stable and no rate-limit or
   memory pressure is visible. Drop back if either appears.
6. Do not wait idle for one engineer when another can be briefed or a report can be reviewed.

## 2. File ownership

One owner per path. Others request changes through their report.

| Path | Owner |
|---|---|
| Root `package.json`, workspace file, lockfile, `tsconfig.base.json`, lint config, `.env.example`, `.gitignore` | ASTRA |
| `packages/contracts/**`, `packages/config/**` | ASTRA |
| `CLAUDE.md`, `BUILD_STATE.md`, `QA_REPORT.md`, `docs/planning/**` | ASTRA |
| `packages/database/prisma/migrations/**`, `packages/database/src/**` | ORION |
| `packages/database/prisma/schema/core.prisma` | ORION |
| `packages/database/prisma/schema/billing.prisma` | TERRA |
| `packages/database/prisma/schema/gateway.prisma` | NOVA |
| `packages/database/prisma/schema/studio.prisma` | SOL |
| `packages/database/seed/**` | ATLAS |
| `apps/api/src/main.ts`, `app.module.ts`, `common/**`, `domains/identity/**` | ORION |
| `apps/api/src/domains/billing/**`, `packages/billing/**` | TERRA |
| `apps/api/src/domains/gateway/**`, `packages/gateway/**` | NOVA |
| `apps/api/src/domains/studio/**` | SOL |
| `apps/api/src/domains/ops/**`, `apps/worker/src/main.ts` | ATLAS |
| `apps/worker/src/jobs/<domain>/**` | that domain's owner |
| `packages/ui/**`, `apps/web/**` (except studio paths) | LUNA |
| `apps/web/src/app/[locale]/(app)/studio/**`, `apps/web/src/features/studio/**`, `apps/web/messages/*/studio.json` | SOL |
| `compose.yaml`, `infra/**`, `scripts/**`, `.github/**`, `tests/**`, `README*.md`, `docs/**` (other than planning, SPEC, agent logs) | ATLAS |
| `docs/agent-logs/<NAME>.md` | that agent |

Single owners required by SPEC §1: migrations → ORION; shared API contracts and shared types →
ASTRA; root configuration and lockfile → ASTRA (engineers add dependencies to their own
package under the install lock and report them; ASTRA reviews the lockfile diff).

Contract changes: an engineer proposes the exact change in its report. ASTRA edits
`packages/contracts`, bumps a short changelog at the top of the file, and notifies affected
engineers in their next message.

## 3. Wave 0 — hour 0 to 1 — ASTRA alone

**Preflight** (results into `BUILD_STATE.md`):

- Confirm the session model is Fable from runtime information. If not, stop and ask the owner
  to run `/model fable`.
- Probe delegation: one trivial call to `orion` with `model: opus` and one to `luna` with
  `model: sonnet` ("reply with your agent name and the model you are running on"). Record the
  answers. If either fails, use the other approved family for that role and report it.
- Confirm `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` are unset.
- Record OS build, shell, Node, package manager, git, Docker (installed, running, can pull),
  CPU cores, RAM, free disk, free ports, installed Edge or Chrome.
- Check that the package registry is reachable. If something is blocked, apply
  `01-analysis-and-decisions.md` §5 and move on.

**Scaffold:**

- `git init`, workspace, strict TypeScript, lint, formatter, Vitest, empty apps and packages.
- Pin current stable versions after checking official documentation.
- Prove one shared type and one shared function import cleanly into api, worker and web, and
  that typecheck, lint, test and build are green on the empty skeleton.
- Write `packages/contracts` from `04-contracts.md`.
- Create the five empty domain modules and wire them into `app.module.ts` and the worker.
- Create the four schema files with a header comment each, and a minimal `compose.yaml` with
  PostgreSQL and Redis (handed to ATLAS afterwards).
- Front-load the dependency set from `02-architecture.md` so engineers rarely need to install.
- Create the git-ignored `.locks/` directory used by the install and Prisma locks.
- Fill "Commands" in `CLAUDE.md`. Commit. **Gate G1.**

## 4. Wave 1 — hour 1 to 5 — the vertical slice (four engineers)

Slice script, which ASTRA runs by hand at the end of the wave:

> Operator approves a 3,000,000 TOMAN payment → workspace wallet shows $10.00 → workspace admin
> creates an API key → a streaming `POST /v1/chat/completions` with that key is answered by the
> demo provider → usage is recorded → the wallet is reduced by exactly the priced amount → the
> dashboard shows the new balance and the request.

| Engineer | Wave 1 deliverables |
|---|---|
| ORION | `core.prisma` (users, sessions, workspaces, memberships, invitations, API keys, audit log); migration pipeline and first consolidated migration including the other schema files; login, logout, session guard; `Principal` for sessions and API keys; workspace context; API key create, list, revoke with show-once secret; append-only and CHECK constraints requested by TERRA |
| TERRA | `packages/billing` money and pricing math; `billing.prisma`; ledger posting; wallet; `BillingPort` (authorize, settle, release, reconcile) ; manual payment request, approve, reject with idempotency; price list v1; Tests C, D, E, J as real-PostgreSQL integration tests |
| NOVA | Canonical model; demo provider; OpenAI-compatible transport; scriptable mock upstream for tests; `GET /v1/models`; `POST /v1/chat/completions` streaming and non-streaming wired to `Principal`, `BillingPort` and usage normalization; `gateway.prisma` (providers, routes, attempts, request records); priority router v1 |
| LUNA | Tokens, brand, base components; app shell; fa/en with RTL/LTR and persisted choice; sign-in; Overview; API Access (create and revoke key); Usage & Billing (balance, top-up request, transactions); Admin › Payments (approve, reject); DEMO indicator |

First 30 minutes of the wave: TERRA and NOVA deliver their schema files so ORION can cut the
first migration. Until then they build against the ports with in-memory fakes.

ASTRA integrates at about hour 3 and hour 4:30, runs the slice script, reads the ledger and
auth code directly, and records evidence. **Gate G2: slice script passes and Tests C, D, E, J
are green.** If G2 is not met by hour 7, stop all P1 work until it is.

Ramp-up during the wave, if capacity allows:

- About hour 2 — **ATLAS**: full `compose.yaml`, `start.ps1` / `stop.ps1` / `verify.ps1`,
  idempotent seed through services, health endpoints, e2e harness.
- About hour 3, once chat streams — **SOL**: `studio.prisma`, chat backend on `GatewayClient`,
  chat UI.

## 5. Wave 2 — hour 5 to 11 — P0 complete (six engineers)

| Engineer | Deliverables |
|---|---|
| ORION | Invitations (single-use, expiring, dev mailbox), member removal and suspension, session revocation, password reset, workspace switching, profile; reseller workspace creation and linking with authorization; operator customer administration; audit log; Test B suite; security headers, CSRF, CORS |
| TERRA | Subscriptions: plans, seats, periods, allowance meter, monthly reset on annual plans, expiry, cancellation, `EntitlementPort`; budgets for workspace, member and API key inside the reservation; credit lots (paid, trial, promotional) with expiry; reseller transfers; refunds, reversals, adjustments; printable pro forma invoice with tax presentation; reconciliation state and sweeper; Tests F, G |
| NOVA | Routing engine: eligibility, weights, margin guard, circuit breaker, health checks, timeouts, bounded retries, backoff, failover before first content; attempt records; rate limits for 1 min, 5 min, 1 h, 1 d, 7 d, 30 d at workspace, member, key, model and plan level; tool calling and structured outputs; `/v1/embeddings`, `/v1/messages`; provider administration API with encrypted credentials; Tests H, I |
| LUNA | People, Settings, Models; reseller area; admin Customers, Providers, Models & Pricing, System Health; landing page and request access; mobile layouts; accessibility pass |
| SOL | Chat complete (history, temporary, rename, delete, regenerate, stop, Markdown, code highlighting, copy, attachments, system instructions, usage and cost) on subscription allowance; playground |
| ATLAS | Scripts verified on this machine (Test A); seed with operator, admin, member, reseller, reseller customer, several workspaces, balances, plans, payments, usage; Playwright suite for the slice and auth in both languages; CI configuration; README drafts |

**Gate G3 at hour 11: every P0 item works end to end; Tests A, B, F, G, H (core), I green.**

## 6. Wave 3 — hour 11 to 17 — P1 breadth

Work the P1 list in `01-analysis-and-decisions.md` §2 in order.

| Engineer | Deliverables |
|---|---|
| NOVA | Native Anthropic and Gemini adapters; OpenAI-compatible presets (OpenAI, DeepSeek, xAI, Mistral, Qwen, OpenRouter, custom) with verified endpoints; Azure OpenAI, Bedrock, Vertex; `/v1/responses`; Gemini-compatible inbound; batch API; image, audio and video provider surfaces; provider contract tests; provider matrix data |
| SOL | Model comparison; knowledge base with cited retrieval; assistants; image, audio and video studios with labelled demo fixtures |
| TERRA | Customer and operator reports with date filters; safe CSV export; usage-to-ledger reconciliation report; volume discounts; alerts at 70 / 90 / 100 %; supplier credit purchases, estimated versus confirmed balances, route profitability |
| ORION | Data deletion controls; export and download authorization; hardening from ASTRA's review; support for other domains |
| LUNA | Financial Reports and charts; remaining admin screens; localization completeness; Persian and Gregorian dates; visual polish; dark mode only if everything else is done |
| ATLAS | README, Persian quick start, API documentation, provider matrix, financial rules document; executed examples; Test K coverage; Test L dataset and harness |

## 7. Wave 4 — hour 17 to 20 — integration

All engineers fix integration defects in their own paths. ASTRA runs every primary workflow in
the browser, validates Windows startup from a clean configuration, and triages.
**Feature freeze at hour 20 (G5).** Unfinished P1 items are marked Deferred, not hidden.

## 8. Wave 5 — hour 20 to 24 — ASTRA-led acceptance

ASTRA personally: reads the critical paths in `QA_REPORT.md`; runs Tests A–L and inspects the
results; reviews screenshots; assigns each defect to the owning engineer; reviews each fix;
re-runs regression; completes `QA_REPORT.md`; writes the final Persian report required by
SPEC §25. Finish early if everything is verified.

## 9. Review protocol (every report)

1. Read the report. Open the files it names; for critical paths read the code, not the summary.
2. Run the commands the engineer says it ran. Compare results.
3. Check ownership: `git status` must show changes only in the engineer's paths.
4. Check the lockfile diff for unreviewed dependencies.
5. Record evidence in `QA_REPORT.md`; update `BUILD_STATE.md`; commit.
6. A defect goes back to the same engineer with a reproduction. The fix is reviewed and the
   regression suite re-run before it counts.

Paths ASTRA always reads line by line: ledger posting and balance update; reserve, settle,
release; payment approval; guards and `Principal` resolution; API key verification; router
failover; rate-limit script; every migration's SQL; credential encryption; CSV export; file
download.

## 10. Context discipline

- Briefs point to files; they do not quote them.
- `BUILD_STATE.md` is updated before any compaction and after every gate.
- Engineers keep their own continuity in `docs/agent-logs/<NAME>.md`.
- ASTRA keeps long outputs (test logs, diffs) out of its own context by reading the failing
  parts only.
