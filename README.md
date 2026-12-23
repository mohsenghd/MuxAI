# MuxAI

Multi-tenant access to AI models for organisations: prepaid API credit, workspace subscriptions,
an OpenAI-compatible gateway, AI Studio, reseller accounts, an operator console and a Supply
Orchestrator for capacity bought from suppliers. The interface
is in Persian (default, right to left) and English.

This is a local MVP. It runs on one Windows machine and has not been deployed anywhere.
Persian quick start: [README.fa.md](README.fa.md).

## Quick start (Windows)

You need Node.js 24 or newer, pnpm, the .NET 10 runtime (for the local Redis-compatible server)
and an internet connection for the first run. Nothing is installed system-wide, no administrator
rights are needed and no machine setting is changed.

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1
```

`-ExecutionPolicy Bypass` applies to that one process only. The script installs dependencies,
starts PostgreSQL and the Redis-compatible server inside the project folder, applies the database
migrations, builds, creates demo data, starts the API, the worker and the web app, and prints
their addresses. It is safe to run again.

| What | Command |
|---|---|
| Check the running stack (processes, health, database, migrations, four reconciliations) | `powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1` |
| Stop the application, keep the data services | `powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1` |
| Stop the data services too | add `-Services` |

Default addresses, on this machine only:

| Service | Address |
|---|---|
| Web app | http://localhost:3000 |
| API | http://localhost:4000 |
| Readiness | http://localhost:4000/health/ready |
| PostgreSQL | 127.0.0.1:54320 |
| Redis-compatible server | 127.0.0.1:63790 |
| Synthetic supplier (demo mode only, a test fixture) | http://127.0.0.1:4500 |

If 3000 or 4000 is busy, the next free port is used and printed. Choose ports yourself with
`-ApiPort` and `-WebPort`. Logs are in `.data\logs`.

## Demo accounts

The first start generates random passwords and API keys and writes them to
`.local\demo-credentials.txt` (ignored by git). They are printed nowhere else.

| Account | What it shows |
|---|---|
| `operator@demo.muxai.test` | Operator console: payments, providers, models and prices, reports, health |
| `admin@funded.demo.muxai.test`, `member@funded.demo.muxai.test` | Funded company with a subscription; the member has a seat |
| `admin@low.demo.muxai.test` | Almost no credit |
| `admin@empty.demo.muxai.test` | No credit; one pending and one rejected payment |
| `admin@reseller.demo.muxai.test` | Reseller |
| `admin@client.demo.muxai.test` | The reseller's customer |

### If the database was recreated

API keys belong to one database. After deleting or recreating the database, the old credentials
file no longer matches, and the start stops with `demo seed refused` without changing anything.
Move the file aside and start again:

```powershell
Move-Item .local\demo-credentials.txt .local\demo-credentials.old
```

## Demo mode and live mode

`MUXAI_MODE` in `.env` selects the mode. The default is `demo`.

- **demo**: a local demo provider answers model requests. No AI model is called and nothing is
  charged by any vendor. It is labelled: a DEMO badge in the header, a "simulated answer" label on
  answers, "(local demo fixture)" in model names, and every demo answer says it is one.
  `muxai-demo-large` accepts images and says how many it received without looking at them. Seller and
  bank details on demo invoices are obviously fictitious. Do not send money to them.
- **live**: the demo provider is absent and there is no fallback to demo answers. No demo data is
  created.

A live installation has no accounts at first. After `pnpm build` and with the migrations applied,
create the first operator from the repository root:

```powershell
pnpm operator:create --email <address>
# the same, without pnpm
node apps/api/dist/create-operator.js --email <address>
```

Do not put `--` before the flags: pnpm 12 passes it on and the command refuses it. The password (at
least 10 characters) is read from standard input only, never from an argument. The whole sequence
and the rules of the command are in [docs/operations.md](docs/operations.md#live-mode-first-start).

## Using the API

Base URL `http://localhost:4000/v1`, with `Authorization: Bearer <API key>`. Create keys under
**API Access**. Send an `Idempotency-Key` header to keep a retry from being run and charged twice
([rules](docs/api-reference.md#39-idempotency-key)). Executed examples for cURL, PowerShell, Python, JavaScript and the OpenAI SDK are
in [docs/api-examples](docs/api-examples/README.md).

The gateway serves `/v1/models`, `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`,
`/v1/batches`, the Anthropic-style `/v1/messages` and the Gemini-style `/v1beta/models`. Endpoints,
accepted, ignored and refused fields, errors and compatibility gaps are in the
[API reference](docs/api-reference.md).

## Plans and Studio features

A subscription plan lists the Studio features it includes (assistants, knowledge base, image, audio,
video). Chat, playground and comparison are in every plan. The demo data has a full "Team" plan and a
"Starter" plan without those features. Rules: [docs/financial-rules.md](docs/financial-rules.md#subscriptions).

## Supply Orchestrator

Under **Supply** in the operator console: suppliers and their agreements, purchased subscriptions,
capacity pools, routing, usage, economics, renewals and incidents. It serves models from capacity
already paid for, only under an approved agreement and within the supplier's limits.

**No real supplier is integrated.** In demo mode a synthetic supplier (a local test fixture) is
started and seeded so the screens and routing can be tried; live mode starts with nothing.
`start.ps1` starts it on http://127.0.0.1:4500 (or the next free port, which it prints); by itself it
is `node tests/fixtures/synthetic-supplier/src/cli.ts --port 4500`.

- [Architecture](docs/SUPPLY_ARCHITECTURE.md), [routing](docs/ROUTING_ENGINE.md),
  [quotas](docs/QUOTA_MANAGEMENT.md), [accounting](docs/SUBSCRIPTION_ACCOUNTING.md)
- [What a real supplier must provide, and how to add one](docs/SUPPLIER_INTEGRATION.md)
- [Operating it](docs/operations.md#supply-operations)

## Second factor

Any user can turn on a time-based one-time code with recovery codes. With it on, signing in and
sensitive operator actions ask for a code. API keys are not affected. In live mode platform operators
must turn it on before those actions (`OPERATOR_SECOND_FACTOR`). A lost second factor:
[docs/operations.md](docs/operations.md#second-factor).

## Configuring a real provider

Real vendor adapters exist but **none has ever been called against the vendor** (see
[docs/providers.md](docs/providers.md)). Calls to a real provider cost money.

Live mode accepts only public HTTPS upstream addresses. A self-hosted OpenAI-compatible server on a
private or loopback address cannot be connected.

1. Sign in as the operator and open **Providers**, then **Add provider**. It is created disabled.
2. On the provider's page choose **Set credentials** and enter the key. It is write-only: it is
   stored encrypted (AES-256-GCM) and never shown again. Never put a provider key in `.env`, in a
   file in this folder, in a command line or in a chat.
3. **Check connection** makes a free, read-only call with the key (usually the provider's model list).
4. Under **Models & Pricing** add a model, a route, its supplier cost and a customer price.
5. **Enable** the provider and the route.

Set a spending limit in the vendor's own console first. These steps were not run with a real key.

## Documentation

| Document | Content |
|---|---|
| [docs/api-reference.md](docs/api-reference.md) | Customer API reference: endpoints, fields, errors, compatibility gaps |
| [docs/api-examples](docs/api-examples/README.md) | API calls with real output |
| [docs/providers.md](docs/providers.md) | Provider matrix |
| [docs/financial-rules.md](docs/financial-rules.md) | How credit, holds, charges and subscriptions work |
| [docs/operations.md](docs/operations.md) | Backup and restore, key rotation, second factor, reconciliation, supply operations, chaos tests, deployment checklist |
| [docs/SUPPLY_ARCHITECTURE.md](docs/SUPPLY_ARCHITECTURE.md) | Supply Orchestrator: design and monitoring |
| [docs/SUPPLIER_INTEGRATION.md](docs/SUPPLIER_INTEGRATION.md) | Onboarding checklist and adapter guide |
| [docs/security](docs/security) | Dependency audit, licences, bill of materials, supplier-credential notes |
| [docs/performance.md](docs/performance.md) | Load tests through supply routing and of Phase 1, soak |
| [docs/COMMERCIAL_READINESS.md](docs/COMMERCIAL_READINESS.md) | What is verified, blocked, and required before commercial activation |
| [docs/SUPPLY_QA_REPORT.md](docs/SUPPLY_QA_REPORT.md) | Supply Orchestrator test results and defect log |
| [docs/gateway-library-evaluation.md](docs/gateway-library-evaluation.md) | Why no gateway library is embedded |

## Developing

```powershell
pnpm typecheck
pnpm lint
```

Test suites and their latest results are listed in [QA_REPORT.md](QA_REPORT.md). Run tests only
against a `muxai_test_*` database, never against the database of a stack you care about.

Browser tests need an installed Chrome or Edge and a running stack:

```powershell
pnpm --filter @muxai/e2e exec playwright test
```

The Supply section has its own suite (both languages, 1440 and 375 px). One command builds and
starts a private stack with the synthetic supplier (database `muxai_test_atlas`, dropped and
recreated; ports 4141, 4142 and 3122), runs the suite and stops it:

```powershell
node tests/e2e/supply-stack.mjs
node tests/e2e/supply-stack.mjs -- --project desktop-en   # arguments after -- go to Playwright
```

A second, separate stack (own ports, database, logs and credentials file) is started by setting
`MUXAI_AGENT` to a short name and `DATABASE_URL` to a `muxai_test_<name>` database.

## Known limitations

- **E-mail is off by default** (`MAIL_DRIVER=none`): invitation and password links are handed over by
  the person who creates them, and demo mode also lists them in the demo mailbox. With
  `MAIL_DRIVER=smtp`, `SMTP_URL` and `MAIL_FROM` they are mailed instead and never shown. Sending was
  verified against a local SMTP sink only: no real mail server, no real STARTTLS upgrade and no
  `smtps://` connection has been tested from this build. See
  [docs/operations.md](docs/operations.md#e-mail).
- **Docker Compose is untested.** `compose.yaml` and `infra/docker` were written without Docker on
  the build machine and have never been run.
- **Video generation has no real provider.** Only the demo provider produces video.
- **CI is untested.** The workflow in `.github` has never run.
- **Background jobs use PostgreSQL (pg-boss).** The BullMQ driver is not available: the local
  Redis-compatible server (Garnet) has no Redis streams.
- **PowerShell 7 is untested.** The scripts were run on Windows PowerShell 5.1.
- No online payment gateway: top-ups are manual bank transfers approved by the operator.
- Invoices are pro forma documents and are not connected to an official tax system.
- Performance numbers describe one development machine only.
- No real supplier is integrated; the Supply Orchestrator has run against the synthetic one only.
- `Idempotency-Key` does not store answers: a repeat is refused, not replayed.
- A changed plan reaches a running subscription only when its renewed term starts. This includes a
  database seeded before the demo plan had Studio features: seed a fresh one to get them at once.
- No enterprise contracts, only negotiated price lists per workspace.
- Payments are in TOMAN; IRR is only a label and is never accepted.
- Batches have no discount.
- Alert thresholds (default 70, 90, 100 %) are platform-wide settings, not per workspace.
- Gemini clients must set the API version to `v1beta`.
- An operator who loses the second-factor device and the recovery codes (where operators must have a
  factor: the device alone) needs another operator, or someone with shell access to the server ([procedure](docs/operations.md#recovery-when-there-is-no-other-operator)).
