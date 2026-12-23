# 01 — Analysis and Decisions

Prepared before the build started, from a full read of `docs/SPEC.md`. It records what the
spec leaves open, what was decided, and what can go wrong. ASTRA may overturn any decision here
after verifying a better one; log the change in `BUILD_STATE.md`.

## 1. Honest scope assessment

The spec describes roughly four products: an identity and workspace platform, a financial
ledger with subscriptions and reseller accounting, a multi-provider AI gateway with five
inbound API dialects, and an AI Studio with chat, RAG and three media studios, plus two
administrative front ends in two languages.

Twenty-four hours with six parallel engineers is enough for a correct, demonstrable P0 and a
broad but uneven P1. It is not enough for all of it at uniform depth. The plan therefore:

- protects P0 with hard gates (G2 at hour 5, G3 at hour 11);
- attempts every P1 feature, in a fixed order, behind those gates;
- reports each feature with its real status rather than stretching thin work to look complete.

Usage limits on the Claude account may pause the run before 24 hours of wall time have been
used. `BUILD_STATE.md` exists so a paused run resumes without repeating work.

## 2. Priority tiers

**P0 — never cut** (SPEC §21): authentication, workspace isolation, prepaid API access,
accurate ledger, credit limits, manual payment approval, subscription chat, provider routing,
reseller credit allocation, bilingual usable interface, reliable local startup.

**P1 — in build order, cut from the bottom if behind:**

1. Admin screens for providers, models and pricing, reports
2. Rate-limit windows beyond per-minute; budgets per member and per key
3. `/v1/embeddings`, `/v1/messages`
4. Native Anthropic and Gemini adapters; OpenAI-compatible presets
5. Playground, model comparison
6. Knowledge base and cited retrieval
7. Custom assistants with bounded steps
8. Reports, CSV export, reconciliation view
9. `/v1/responses`, Gemini-compatible inbound endpoints
10. Azure OpenAI, Bedrock, Vertex adapters
11. Batch API
12. Image studio, audio studio
13. Video studio
14. Dark mode

## 3. Ambiguities resolved

| Topic | Decision | Reason |
|---|---|---|
| "You are Fable … You are ASTRA" | ASTRA is the main Claude Code session on Fable. It orchestrates, reviews and tests; it writes only shared scaffolding, contracts and state files. | Matches "Fable manages, reviews and independently tests". |
| Money unit | Integer nano-USD (`bigint`), 1 USD = 1,000,000,000. | Token prices go below a micro-dollar per token; nano keeps per-request cost exact. |
| TOMAN vs IRR | Currency enum has `USD`, `TOMAN`, `IRR` as distinct values. 1 TOMAN = 10 IRR. Payments are entered in TOMAN. | Spec requires explicit distinction. |
| Tax | Configurable percentage shown on invoices on top of the credit amount; stored on the invoice in payment currency; not part of wallet credit. | Test C: 3,000,000 TOMAN "before applicable taxes" must equal exactly $10.00. |
| Member "allocation" | Budgets are spending caps on the single workspace wallet, checked inside the reservation transaction. Money does not move between members. | Caps cannot create money by construction. |
| Reseller credit | Real ledger transfer from the reseller wallet to the customer wallet, paid lots only, one level, no upward transfer except operator reversal. | Matches Test G and prevents circular transfers. |
| Reseller pricing | The reseller price list applies to the reseller workspace and its customer workspaces. The reseller's own margin with its customers is outside the platform. | Simplest one-level model; no settlement system required. |
| Roles | `PlatformOperator` is a flag on the user. Workspace roles are `ADMIN` and `MEMBER`. Reseller is a capability on a workspace. | Three roles, reseller as capability, as specified. |
| Future B2C | Workspace has a `type` (`ORGANIZATION`, `PERSONAL`); only `ORGANIZATION` is creatable. | Data model ready, no consumer checkout. |
| Subscription vs API credit | Two separate meters. Studio draws on the seat allowance; API keys draw on the wallet. A plan may explicitly include an API credit grant. | Spec forbids silent spill-over in both directions. |
| Seat reassignment | The allowance meter belongs to the seat and period, not the user. A reassigned seat keeps its consumption. | Prevents fresh allowances by reassigning. |
| Subscription revenue | Recognized straight-line over the service period, computed from immutable invoice rows at report time. | Auditable without a recognition job. TERRA may switch to posted entries if time allows. |
| Prompt storage | Customer API prompts and responses are never stored. Studio chat is stored because the user asked for history; temporary conversations are not stored. | SPEC §19. |
| LiteLLM | Evaluate and record the evaluation in `docs/`. Expected outcome: not embedded. It adds a Python runtime and puts usage accounting outside our control. | Spec requires evaluation and billing control. |
| Provider SDKs | Plain HTTP for OpenAI-compatible, Anthropic and Gemini. Official SDK or auth library only where signing requires it (AWS SigV4, Google service accounts). | Raw usage fields stay visible; fewer dependencies. |
| Demo retrieval | In demo mode embeddings are a deterministic local character n-gram hashing vector, labelled as demo. Live mode uses a configured embedding route. | Works offline for Persian and English without pretending to be a model. |
| Unverified providers | With no credentials, every live adapter is "Implemented but unverified" and covered by contract tests built from documented payloads. | SPEC §23. |
| Gemini-compatible key | Accept `x-goog-api-key` header; accept `?key=` for compatibility but document the header as preferred. | Keys in URLs leak into logs. |

## 4. Claude Code mechanics that shape the plan

Checked against the Claude Code documentation on 2026-12-23. Re-check if behaviour differs.

- Subagent definitions live in `.claude/agents/*.md`. The `model` field accepts `sonnet`,
  `opus`, `haiku`, `fable`, a full model ID or `inherit`. A `model` passed on the `Agent` call
  wins over the definition, which wins over `CLAUDE_CODE_SUBAGENT_MODEL`.
- `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` makes the environment variable override everything.
  Preflight must confirm neither variable is set.
- Built-in `claude-code-guide` and `web-fetch` agents run on Haiku; `Explore`, `Plan` and
  `general-purpose` take an implicit model. None of them may be used in this project.
- Subagents can nest up to three levels by default. `.claude/settings.json` sets
  `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` and each definition disallows `Agent`, so engineers
  cannot spawn helpers on an unapproved model.
- Subagents start in the background by default and are resumed with `SendMessage` using the
  agent name or ID. A resumed agent keeps its history.
- `isolation: worktree` branches from the default branch, not the current `HEAD`. It is not
  used: all engineers share one tree with strict path ownership.
- Fable is selected with `/model fable`; `.claude/settings.json` requests it. Some requests can
  trigger an automatic fallback to another model. If that happens during the run, record it.
- The `WebFetch` tool summarizes pages with a small model internally. That is documentation
  lookup, not delegated development, but it is disclosed here. Where practical, fetch raw
  documentation text with a shell HTTP client instead.

## 5. Environment risks

| Risk | Handling |
|---|---|
| Docker Desktop missing or not running | Preflight detects it. Fallback: existing local PostgreSQL and Redis. Report what is missing; install nothing system-wide. |
| Registry or binary downloads blocked or slow (container images, Prisma engines, Playwright browsers) | Try once with a short timeout, then switch: native services, an installed browser channel for Playwright, a registry mirror only if the owner already configured one. Never loop on a failing download. |
| Native Node modules fail to build on Windows | Choose libraries with prebuilt Windows binaries. No toolchain installs. |
| Long paths, spaces in paths, CRLF | `.gitattributes` is in place. Scripts quote every path. Keep package names short. |
| PowerShell execution policy blocks scripts | Document the per-process invocation. Never change machine policy. |
| Ports 3000 / 4000 occupied | `start.ps1` picks free ports and prints them. |
| Several agents in one tree | Path ownership, install and Prisma locks, per-agent ports, databases and Next output directories (`CLAUDE.md`). |
| Module-format friction between NestJS, Next.js and shared packages | Wave 0 proves a shared-package import in api, worker and web before any engineer starts. |
| Version drift since this plan was written | Wave 0 pins current mutually compatible stable versions from official documentation. |

## 6. Explicitly out of scope (SPEC)

Online payment gateway, official tax-system integration, public consumer checkout, enterprise
SSO, holding or department hierarchies, multilevel resellers, affiliate commissions, a full
accounting system, Go, Kubernetes, Kafka, ClickHouse, microservices, any automation of personal
provider accounts, paid load testing, public deployment.

## 7. Open items ASTRA must verify in Wave 0

1. Main session really runs on Fable; Opus and Sonnet subagents really start.
2. Docker availability, or the native fallback path.
3. Current stable versions and their compatibility (Next.js, NestJS with Fastify, Prisma,
   Tailwind, shadcn/ui, BullMQ, Vitest, Playwright).
4. Prisma multi-file schema support in the pinned version (otherwise one schema file with
   ORION as sole editor and schema changes requested through reports).
5. Streaming from the API reaches the browser unbuffered through whichever path the web app
   uses (direct CORS call or Next.js rewrite).
