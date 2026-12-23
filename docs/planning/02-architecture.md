# 02 — Architecture

Modular monolith. One API process, one worker process, one web app, PostgreSQL, Redis. The AI
gateway is a library with no framework or database imports, so it can be extracted later.

Library names below are recommendations as of planning time. Wave 0 verifies each one is
current, maintained, suitably licensed and compatible, then pins versions.

## Repository layout

```
muxai/
  apps/
    api/        NestJS + Fastify: /api (session), /v1 and /v1beta (API key), /health
      src/main.ts, app.module.ts, common/         ORION
      src/domains/identity/                       ORION
      src/domains/billing/                        TERRA
      src/domains/gateway/                        NOVA
      src/domains/studio/                         SOL
      src/domains/ops/                            ATLAS
    worker/     BullMQ processors
      src/main.ts                                 ATLAS
      src/jobs/{identity,billing,gateway,studio}/ domain owners
    web/        Next.js App Router                LUNA (studio routes: SOL)
  packages/
    contracts/  Zod schemas, DTO types, ports, error codes      ASTRA
    config/     tsconfig, eslint, env schema                    ASTRA
    database/   Prisma schema (one file per domain), client     ORION (+ domain schema files)
    billing/    money, pricing, margin, proration — pure        TERRA
    gateway/    canonical model, adapters, router — pure        NOVA
    ui/         tokens, components, brand                       LUNA
  infra/ scripts/ tests/ docs/ compose.yaml                     ATLAS
```

`app.module.ts` imports five domain modules that ASTRA scaffolds empty in Wave 0
(`IdentityDomainModule`, `BillingDomainModule`, `GatewayDomainModule`, `StudioDomainModule`,
`OpsDomainModule`). Each owner registers controllers and providers inside its own domain
module, so no one needs to edit a shared file afterwards. The worker is wired the same way.

## Dependency direction

```
web ──HTTP──> api ──> domains ──> packages/{billing,gateway,database,contracts}
                      domains talk to each other only through ports in packages/contracts
packages/gateway ──> packages/contracts only
packages/billing ──> packages/contracts only
```

- Gateway needs billing: it receives a `BillingPort`. Studio needs the gateway: it receives a
  `GatewayClient`. Nobody imports another domain's services or tables directly.
- A domain reads only its own tables. Cross-domain data comes through a port.

## Backend

- NestJS on Fastify, REST, Server-Sent Events for streaming. Validation with Zod schemas from
  `packages/contracts` at every boundary.
- PostgreSQL through Prisma. Raw SQL (`$queryRaw`) is expected for row locks
  (`SELECT … FOR UPDATE`), balance updates and reports. `bigint` columns for money.
- Redis for BullMQ queues, rate-limit counters (atomic Lua) and short-lived caches. Nothing
  financial is decided from Redis.
- Worker jobs: batch requests, provider health checks, document ingestion, media jobs,
  reservation sweeper, credit expiry, subscription renewal and expiry, alerts. Every job is
  idempotent and carries the workspace ID it acts for.
- Modes: `MUXAI_MODE=demo|live`. In demo the demo provider is registered and seeded, and the
  UI and API expose a DEMO indicator. In live the demo provider does not exist; unconfigured
  providers are disabled with an honest status; nothing falls back to fake output.

## Security design

| Concern | Design |
|---|---|
| Passwords | argon2id, library with Windows prebuilt binaries |
| Sessions | Opaque random token in an httpOnly, SameSite=Lax cookie; SHA-256 hash in the database; idle and absolute expiry; revoked on logout, suspension, password change |
| CSRF | SameSite cookie + Origin check + a required custom header carrying a per-session token on every state-changing `/api` request |
| CORS | Allow only the configured web origin, with credentials. `/v1` allows no browser credentials |
| API keys | `mux_<keyId>_<secret>`; the secret is 32 random bytes; store HMAC-SHA-256(secret, server pepper); constant-time compare; shown once; `last_used_at` updated asynchronously |
| Authorization | `Principal` resolved once per request by a global guard; role and capability decorators; every repository call takes `workspaceId` |
| Isolation | Workspace ID in every query predicate, cache key, queue payload, storage key and export; cross-workspace test suite (Test B) |
| Provider credentials | AES-256-GCM with a key from the environment, generated locally on first start; API returns only `configured` and the last four characters |
| Upstream destinations | Operator-configured base URLs only; HTTPS only (HTTP for localhost in demo); private ranges blocked in live; redirects not followed |
| Uploads | Size limit, content sniffing, extension allow-list, random stored names, never executed, never served statically |
| Downloads and exports | Through an authorized API endpoint with `Content-Disposition: attachment`; CSV cells starting with `= + - @` are neutralized |
| Logs | Structured JSON with request ID; redaction of authorization headers, cookies, API keys, passwords, tokens, provider credentials; no prompt or response bodies |
| Rendering | Markdown through a sanitizing pipeline; no raw HTML |
| Audit | Append-only audit log for sign-in, membership, key, payment, pricing, provider and adjustment actions |
| Rate limiting | Per-IP limits on authentication endpoints; per-principal limits on `/v1` |

## Storage

`StoragePort` with a local filesystem implementation under `./storage` (git-ignored) and an
S3-compatible implementation behind the same interface. Object keys start with the workspace
ID. Objects are reachable only through the API.

## Frontend

- Next.js App Router, TypeScript, Tailwind, shadcn/ui components adapted into `packages/ui`,
  TanStack Query for server state, React Hook Form with Zod, an accessible chart library.
- Locale routing with `fa` default and `en`. `dir` set on `<html>`. Only logical CSS
  properties. A `<bdi>`/LTR wrapper component for keys, code, URLs and identifiers.
- Fonts self-hosted: one Persian family and one Latin family under an open licence
  (for example Vazirmatn and Inter, both OFL — verify before use). No runtime CDN.
- Dates through `Intl.DateTimeFormat` with the Persian calendar for `fa`.
- The API client is generated or typed from `packages/contracts`. Money stays a string.
- Session cookie flows same-site between web and API on localhost. Verify in Wave 1 that
  streamed responses arrive unbuffered in the browser.

## AI Studio

- Chat, playground and comparison call `GatewayClient` in-process with a session principal and
  `funding: 'subscription'`.
- Knowledge base: text extraction (PDF, TXT, Markdown) in the worker, chunking with overlap,
  vectors in PostgreSQL (pgvector if the image is available; otherwise a plain array column
  with in-process scoring is acceptable at demo scale), plus keyword search. Every query
  filters by workspace ID and by the documents the assistant may use.
- A PDF with no extractable text is marked `needs_ocr` and reported to the user.
- Assistants: loop with a hard step limit, tools limited to retrieval and arithmetic.
- Media: provider surfaces in the gateway; demo fixtures carry `demo: true` in the record, the
  API response and the UI.

## Observability

Request ID on every request and log line; `/health/live` and `/health/ready`; latency and error
counters per route and per provider route; a small operator-only metrics endpoint that feeds
the System Health screen; process memory and event-loop lag.

## Local runtime

- `compose.yaml` defines PostgreSQL, Redis and the three application services with health
  checks and named volumes, bound to localhost.
- `scripts/start.ps1` is the single entry point. ATLAS decides after preflight whether the
  default runs application services in containers or on the host with only the data services
  in containers; both paths must exist if Docker is present, and a no-Docker path must exist
  regardless.

## Things to verify before relying on them

Prisma configuration and multi-file schema in the pinned major version; Tailwind and shadcn/ui
compatibility; NestJS with the current Fastify major; decorator metadata with the chosen
TypeScript build tool; BullMQ on Windows hosts; Playwright with an installed browser channel.
