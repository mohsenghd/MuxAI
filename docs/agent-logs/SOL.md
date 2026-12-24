# SOL log

## SOL report — Wave 1: Studio chat and playground (2026-12-23 04:23)

Work completed:
- `studio.prisma` (conversations, messages, attachments) + `domains/studio/sql/01-constraints.sql`
  (one STREAMING answer per conversation, non-negative charge). Settled for migration 2.
- `/api/studio/*` (surface and SSE protocol documented in `packages/contracts/src/http/studio.ts`):
  context, conversation CRUD, send, stop by client abort, regenerate, temporary chat, attachments,
  playground run/estimate. Always `funding: 'subscription'`. No prompt text logged or audited.
- Web `/[locale]/studio`: Chat and Playground; Compare/Assistants/Knowledge/Image/Audio/Video show
  "not available yet". fa/en strings, sanitized Markdown, remote images never loaded.

Tests executed (from apps/api, `DATABASE_URL=<muxai_test_sol> REDIS_KEY_PREFIX=sol:`):
- `pnpm exec vitest run test/studio` -> 2 files passed, 1 skipped; 26 passed, 1 skipped (manual server)
- `pnpm exec tsc --noEmit -p tsconfig.json` (api and web) -> clean
- web `pnpm exec vitest run test/studio` -> 7 passed
- eslint on Studio paths -> clean; `prisma validate` -> valid
- Playwright (installed Edge) fa/en at 1440 and 390: `docs/screenshots/studio/` (34 files)

Verified only against fakes: subscription billing and allowance (TERRA's entitlements were not
usable during the work). The real GatewayClient + demo provider was exercised with a fake BillingPort.
Refusal, Markdown and no-subscription screens used browser-side intercepted responses.
No real provider was called.

Known limitations: no attachments in temporary chats; the whole stored history is sent to the model
(no truncation); a stopped answer has no usage/cost on the message; no OCR; playground is single-turn.

Integration requirements:
- TERRA: provide ENTITLEMENT_PORT (authorize/settle/release/getAllowance) and subscription funding in
  BillingPort incl. estimateCost; then run a real-entitlement chat end to end.
- NOVA: keep `charged` on the final usage event; it is absent when the caller aborts.
- LUNA: `lib/api/client.ts` lacks PATCH/DELETE/multipart/streaming (Studio has its own fetch in
  `features/studio/api.ts`); at 390 px in fa the header workspace name is clipped at its start.
- Seed (ATLAS): a subscription seat for the demo member, and demo customer prices.
- A vision-capable model is needed for image attachments to work end to end (demo models have none).
- `apps/web/test/studio/studio-lib.test.ts` sits in LUNA's test folder (web vitest only includes test/**).

## SOL report — interim: real billing, web build, context budget, stopped charge (items 1-4)

Work completed:
- Real billing module in `test/studio/billing.test.ts` (no fakes): seat allowance consumed, wallet unchanged,
  402 ALLOWANCE_EXHAUSTED with resetAt, seatless member 402 NO_ACTIVE_SUBSCRIPTION, 403 MODEL_NOT_IN_PLAN,
  stopped answer stores its charge, reconciliation clean.
- Web build passes with `NEXT_DIST_DIR=.next-sol`; `next-env.d.ts` restored to the git content.
- Context budget (`domains/studio/context-budget.ts`): oldest turns first, system and latest user turn kept,
  `omittedMessages` stored and shown in fa/en.
- Manual G3 check on `muxai_test_sol`: ATLAS seed, sign in as member@funded.demo.muxai.test, one chat,
  allowance consumed by exactly the charge, wallet unchanged (temporary test, removed afterwards).

Files modified: studio domain (context-budget.ts, chat.service.ts, stream-run.ts, mappers.ts), studio.prisma
(`omitted_messages`), contracts http/studio.ts, web features/studio (chat.tsx, message.tsx), messages/*/studio.json,
test/studio (billing, context-budget, subscription added; gateway.test.ts and fake-billing.ts deleted).
Dependencies added: none.

Tests executed: `vitest run test/studio` (api, muxai_test_sol, REDIS_KEY_PREFIX=sol:), web `vitest run test/studio`,
both typechecks, eslint on studio paths, prisma validate, web build, browser check of the trimming note (en 1440, fa 390).
Actual results: api 33 passed, 1 skipped (manual server); web 7 passed; web typecheck and eslint clean; api typecheck
has 2 errors, both in NOVA's unfinished gateway files.

Known limitations: chat.test.ts still uses a fake GatewayClient and fake EntitlementPort (protocol and error paths).
context-budget.test.ts is a pure unit test.
Integration requirements: third migration for `studio_messages.omitted_messages` BEFORE running an API built from
this tree against `muxai_dev`.

## SOL report — Wave 3: comparison, assistants, knowledge base, media studios (items 5-8)

Work completed:
- Comparison: up to three models, one gateway call each (own reservation, stop, time, tokens, charge);
  per-model and combined maximum cost before running.
- Knowledge base: PDF/TXT/Markdown, private or workspace, `studio.ingest` job, demo embeddings labelled,
  scanned/unreadable files reported, signed downloads, delete removes passages and file.
- Assistants: private or shared presets, bounded steps, `knowledge_search` and `calculator` only, cited
  excerpts re-checked against the reader's access on every view.
- Media: image, speech, transcription (WAV), video as `studio.media` jobs with progress and cancel; demo
  labelled in UI, API, record and file name; unavailable state when no capable model.
- Purge on `workspace.deleted` / `user.deleted`.

Tests executed: `vitest run test/studio` (muxai_test_sol, prefix sol:) 50 passed, 1 skipped (manual server);
web vitest 19 passed; api and web typecheck clean; eslint on studio paths clean; web build passed;
Playwright on Edge (en/fa, 1440/390) for knowledge, assistants, cited chat, comparison, image, audio, video.
`vitest run test/isolation`: 33 passed, 1 failed (reviewed route list lacks the new studio routes; ORION's file).

Known limitations: no image edit; transcription takes WAV only; a media job whose worker dies stays RUNNING
until cancelled; indexing cost is not stored per document (`embed` returns no `charged`); cancelling a
media job the provider already started leaves its hold in RECONCILE; assistants exercised with the demo
provider only; live-mode unavailable state not exercised in a browser.
Integration requirements: ORION add studio routes to the isolation test's reviewed list; worker process
needed for indexing and media.

## SOL report — Wave 3 follow-up (stale jobs, assistant cost limit, Persian documents, image editing, WAV, seeded-member check)

Work completed:
- Media jobs: worker heartbeat every 30 s; QUEUED over 15 min or RUNNING silent over 3 min is shown as FAILED / WORKER_LOST and can be removed. Studio makes no billing call for it.
- Assistants: `maxCostPerRun` (contract `positiveUsdAmountInputSchema`), checked with `gateway.estimate` before every model call; refusal ASSISTANT_COST_LIMIT (409 before output, stream error afterwards). Embedding search cost is not counted.
- Persian: PDF lines containing RTL text are rebuilt from glyph positions (`pdf-rtl.ts`); comparison form ignores digit script, Arabic yeh/kaf and half-space (`search-text.ts`); retrieval also keeps passages holding 60% of the question's words.
- Image editing: `POST /api/studio/media/image-edits` (multipart), source field in the Image tab.
- WAV-only transcription stated and enforced in the UI.
- Browser check with the seeded member@funded.demo.muxai.test on the production build, fa/en, 1440/390.

Tests: test/studio 56 passed, 1 skipped; web vitest 20 passed; test/isolation 47 passed, 1 failed (route list lacks the new image-edits route, ORION); api/web typecheck, eslint on studio paths, prisma validate, next build passed.

Known limitations: demo embeddings are weak on long passages (mitigated by word matching); Edge-printed PDFs carry no half-space; PDF reconstruction tested with one producer (Edge); heartbeat has no test of its own; documents indexed before this change should be re-indexed; chat.test.ts still uses fake gateway/entitlements.

Schema: studio.prisma settled (adds studio_assistants.max_cost_nano_usd; CHECK in sql/01-constraints.sql).

## SOL report — heartbeat, real-module chat tests, parked holds

Work completed: media timestamps follow the injected clock and progress never goes backwards; heartbeat test; silent-provider cancel (stall, timeout) and route-timeout tests (hold stays RECONCILE); Cancelled and timed-out jobs explain the held amount (en, fa, browser-checked for cancel); chat.test.ts runs on the real gateway, demo provider and billing (fakes removed from harness.ts); knowledge hint says indexing cost is in usage records, not per document (no schema change).

Tests: test/studio 59 passed, 1 skipped (see the final run in the handback).

## SOL report — SPEC §17 feature inventory (read-only)

State: T = implemented+tested, NT = implemented, no test, P = partial. Browser (my own stack, real API, demo provider, at the time of my runs): Y = operated and result seen; R = control rendered, never operated; I = seen only with intercepted API responses; N = not seen.
Code: W = apps/web/src/features/studio/, A = apps/api/src/domains/studio/. Tests are in apps/api/test/studio/ unless a path is given. "T" proves the API behaviour, not the UI control.

| Item | State | Entry point | Proof (file: test) | Browser |
|---|---|---|---|---|
| **Chat** | | | | |
| Multi-turn | T | A chat.service.ts | chat: sends system instructions and the earlier turns | Y |
| Streaming | T | A stream-run.ts | chat: streams the answer, stores usage and the charge | Y |
| Model selection | T | W model-select.tsx | chat: does not offer a model the member cannot use | Y |
| Conversation history | T (list API) | W sidebar.tsx | chat: creates, lists, renames and deletes | R (list seen; reopening never clicked) |
| Temporary (not stored) | T | W chat.tsx | chat: writes no conversation, message or attachment rows | I |
| Rename | T | W sidebar.tsx | chat: creates, lists, renames and deletes | R |
| Delete | T | A conversations.service.ts | same; removes stored files with the conversation | R |
| Regenerate | T | A chat.service.ts | chat: replaces the last answer and keeps the question | R |
| Stop (partial answer is charged once for what was produced) | T | A stream-run.ts | chat: keeps a partial answer when the client stops, and charges it once | Y |
| Markdown, sanitised (no raw HTML, rehype-sanitize, remote images not loaded) | NT | W markdown.tsx | none | I |
| Code highlighting (rehype-highlight) | NT | W markdown.tsx | none | I |
| Copy buttons (message, code, examples) | NT | W markdown.tsx CopyButton | none | R |
| File attachment (TXT, MD, PDF; extracted text sent with the message; scanned PDF refused) | T | A attachments.service.ts | chat: extracts text from Markdown and PDF | Y (MD only) |
| Image attachment (PNG/JPG/WEBP as base64 to vision models only) | P: no demo model has vision and the demo provider ignores images, so it cannot be shown in demo | A attachments.service.ts | chat: sends images only to vision models (vision switched on in test DB) | N |
| System instructions | T | W chat.tsx | chat: sends system instructions and the earlier turns | R |
| Usage and cost | T | W meta.tsx UsageLine | chat: streams the answer... moves the allowance | Y |
| **Playground** | | | | |
| Model selector | T | W playground.tsx | chat: passes the settings through | R (default model used) |
| System prompt | NT (in request schema; not asserted) | W playground.tsx | none | R |
| Temperature | T | W playground.tsx | chat: passes the settings through | R |
| Max output tokens | T | W playground.tsx | chat: passes the settings through | R (default used) |
| Structured output (text, JSON object, JSON schema) | T (schema passed through; output not validated against it) | W playground.tsx | chat: passes the settings through | R |
| Tool configuration (calls shown, never executed) | T | W playground.tsx | chat: passes the settings through | Y |
| Streaming | T | A stream-run.ts | chat: passes the settings through | Y |
| Token usage | NT (in playground) | W meta.tsx | none specific | Y |
| Cost estimation | T | A studio.controller.ts | chat: passes the settings through | R |
| API examples (cURL, PowerShell, Python, JS) | P: shape unit-tested, never executed against /v1 | W examples.ts | apps/web/test/studio/studio-lib: API examples | R |
| **Comparison (up to 3)** | | | | |
| Responses | T | W compare.tsx | billing: estimates each model... reserves and charges each column | Y |
| Response time (measured in the browser) | NT | W compare.tsx | none | Y |
| Token consumption | NT (display) | W compare.tsx | none specific | Y |
| Actual cost | T | A studio.controller.ts compare/run | billing: same test | Y |
| Individual failures | P: per-model refusal at estimate tested; a column failing mid-run is not | W compare.tsx | billing: ...reports a refusal per model | N |
| **Assistants** | | | | |
| Name | T | W assistants.tsx | knowledge: assistant tests (create) | Y |
| Description | NT | A assistants.service.ts | none | R |
| Instructions | NT (no test that they reach the model) | A chat.service.ts instructionsFor | none | R |
| Model | T | A assistants.service.ts | knowledge: assistant tests | R |
| Edit / delete | P: only the 403 for a non-owner is tested | A assistants.service.ts | knowledge: answers a shared assistant only from... | R |
| Knowledge documents | T | A assistant-run.ts | knowledge: keeps two workspaces... apart | Y |
| Tools: knowledge_search, calculator (nothing else) | T | A assistant-run.ts, calculator.ts | knowledge: stops at the step limit; tools: calculator | Y search, R calculator |
| Usage limits | P: max steps and max cost per answer only; no per-day or per-user limit of its own (plan rate limits and allowance apply) | A assistant-run.ts | assistant-cost; knowledge: refuses an answer that could cost more | Y cost, R steps |
| Bounded steps (1-8) | T | A assistant-run.ts | knowledge: stops at the step limit and charges every model call | R |
| **Knowledge base** | | | | |
| PDF | T | A text-extract.ts, pdf-rtl.ts | knowledge: keeps the reading order of a mixed... PDF | N (only a scanned PDF) |
| TXT | NT (no knowledge test with .txt) | A file-type.ts | none | N |
| Markdown | T | A documents.service.ts | knowledge: indexes a Persian Markdown file | Y |
| Upload | T | A documents.service.ts | knowledge: reports scanned and unsupported files | Y |
| Text extraction | T (no OCR; scanned reported) | A text-extract.ts | knowledge: reports scanned and unsupported files | Y |
| Chunking | T | A chunking.ts | tools: chunking | Y (passage count) |
| Indexing (worker job) | T (job run directly, not through the queue) | A jobs/ingest.job.ts | knowledge: all indexing tests | Y |
| Retrieval | T (quality with demo vectors is weak) | A knowledge.service.ts | knowledge: keeps two workspaces... apart | Y |
| Source references | T | A knowledge.service.ts | knowledge: ...forgets deleted sources | Y |
| Document deletion | T | A documents.service.ts | knowledge: ...forgets deleted sources | R |
| Privacy (owner only unless shared to the workspace) | T | A access.ts | knowledge: keeps two workspaces... private documents private | R |
| Share toggle, retry, successful download | NT | A documents.service.ts | none (only refused downloads are tested) | R |
| Live embedding route (first embedding model of the gateway) | P: never run against a real provider; demo uses hashing vectors, not semantic | A knowledge.service.ts embed | none for live | N |
| **Image** | | | | |
| Prompt | T | A media.service.ts | media: generates a labelled demo image | Y |
| Model | T | W media.tsx | media: lists the capable demo models | R |
| Supported dimensions | T | W media.tsx | media: refuses bad parameters | R |
| Preview | T (file served) | W media.tsx Preview | media: generates a labelled demo image | Y |
| Download | T (endpoint) | A media.service.ts fileLink | media: generates a labelled demo image | R |
| Usage cost | T | A jobs/media.job.ts | media: generates a labelled demo image | Y |
| Demo labelling (UI, record, file name) | T | A media.service.ts | media: generates a labelled demo image | Y |
| Edit an uploaded picture | T | A media.service.ts editImage | media: edits an uploaded picture | Y |
| **Audio** | | | | |
| Speech-to-text (WAV only; demo returns fixed text) | T | A media.service.ts transcribe | media: runs speech, video and transcription | Y |
| Text-to-speech | T | A jobs/media.job.ts | same | Y |
| Playback | NT | W media.tsx Preview | none | R (player shown, not played) |
| Download | NT (audio) | A media.service.ts fileLink | none for audio | R |
| Usage cost | T | A jobs/media.job.ts | media: runs speech, video and transcription (usage records) | Y |
| Demo labelling | T | A media.service.ts | same | Y |
| **Video** | | | | |
| Generation request | T | A media.service.ts | media: runs speech, video and transcription | Y |
| Background job (worker) | P: no test goes through the queue; I ran handlers in my API test server with role worker, never the separate worker.ts | A jobs/media.job.ts | media tests call the runner directly; heartbeat test | Y (that server) |
| Progress | P: coarse demo steps; only final 100 is asserted | A jobs/media.job.ts | none for intermediate values | Y (bar) |
| Cancellation | T | A media.service.ts cancel | media: charges nothing for a cancelled...; keeps the hold for review | Y |
| Result preview | NT (video) | W media.tsx Preview | none | Y (loaded, not played) |
| Private download | T for images only (same endpoint) | A media.service.ts fileLink | media: generates a labelled demo image | R |
| Usage cost | T | A jobs/media.job.ts | media: runs speech, video and transcription | Y |
| Live mode: no provider offers video; by code the tab says "Video generation is unavailable. No connected provider offers this to your workspace or plan." | P: never run in LIVE | W media.tsx | none | N |
| **Refusals** | | | | |
| No seat: banner says requests will be refused (never wallet); API 402; media tabs say a seat is needed | T | W meta.tsx Allowance | chat: maps NO_ACTIVE_SUBSCRIPTION; media: refuses... without a subscription | I |
| Allowance exhausted: 402 with reason and reset date, nothing stored | T | A stream-run.ts, W errors.ts | chat: maps ALLOWANCE_EXHAUSTED; billing: spends the seat allowance... | I |
| LIVE with no provider: by code, demo models are hidden, so "No model is available"; media unavailable; indexing fails with "No embedding model is available to you" | P: never run or tested in LIVE | W chat.tsx, knowledge.tsx | none | N |

Also: apps/web/src and messages were edited by others after my browser runs, so Y/R describe the build I ran. tests/e2e/specs/workflows/studio.spec.ts (ATLAS, Test K) exists; I did not run it.

## SOL report — hardening round: plan tools and test gaps (2026-12-23)
- Plan tools enforced on the server (403 `TOOL_NOT_IN_PLAN` {tool}; 402 `NO_ACTIVE_SUBSCRIPTION` without a seat).
  Rule: look the named resource up first (404), then seat/tool. Needed only to create or run (upload, retry,
  create/edit assistant, send/regenerate with assistant, media estimate/create/edit/transcribe, both jobs).
  Listing, reading, downloading, sharing, cancelling and deleting own data need neither.
- UI: a locked tab shows the reason and keeps existing items listed; no create controls.
- New tests: plan-tools.test.ts, gaps.test.ts, web markdown and plan-feature tests.
- `vitest run test/isolation test/studio`: 120 passed, 1 skipped. web vitest 42 passed. web build passes.
- Browser (en, fa): locked Video and Assistants tabs, allowed Knowledge tab.
- Open: image attachment browser check waits for NOVA's vision demo model. TabsList shows a stray vertical
  scroll control in Studio (packages/ui, LUNA).

## SOL report — image attachments end to end, locked composer (2026-12-23)
- UI: a model without vision no longer offers or uploads pictures; a pending picture plus such a model disables Send
  with the reason. An assistant conversation whose assistant the plan no longer covers has a disabled composer that says why.
- chat.test.ts uses the real `muxai-demo-large` vision flag (no database edit) and checks refusal and the demo image line.
- `vitest run test/studio test/isolation`: 120 passed, 1 skipped; web vitest 42 passed; web build, typecheck, lint pass.
- Browser (fa/en, 375/1280, mixed combinations) on a fresh database: attach, answer, cost, tokens, reload, refusal, lock.
- demo-server.test.ts: `127.0.0.1:4131/plan?tools=a,b` changes the fixture member's plan.
- LUNA: `TabsList` scrolls 1px vertically (client 37px, scroll 38px; `overflow-x-auto` with `-mb-px` triggers).

## SOL report — Phase 2 Wave 2: supply usage and economics screens (2026-12-23)
- New: `/admin/supply/usage`, `/admin/supply/economics`, `features/admin/supply-analytics/**` (drawer tabs
  `accountDrawerTabs`, `RoutingCharts`), namespace `supply-analytics` (fa/en), `apps/web/test/supply-analytics.test.tsx`.
- web vitest 63 passed, typecheck clean, eslint clean on own paths. No new dependency.
- Browser (real API, private db, fa/en, 1440/375): usage, economics and a temporary preview of the tabs, no
  overflow or errors. The request-history table and the distribution rendering were written after that run.
- Open: LUNA mounts the tabs and `RoutingCharts`; VEGA usage endpoint; TERRA summary source/confidence fields.

## SOL report — Phase 2 Wave 2: adapted to contracts 0.2.1+ (2026-12-23)
- Usage screens use VEGA's `usage` route (totals, rows, time series). Economics uses the server's cost/revenue per
  million, purchase/landed cost, usage source/confidence/unknown attempts and `grossProfitBasis`. Quota windows show
  their size from `windowSeconds`/`calendarUnit`.
- Fixtures completed; the assertions for the removed browser-side per-million function went with the function and are
  replaced by a test that the server's figure is shown. Request-history tests added.
- web vitest 69 passed, typecheck and eslint clean. Not yet seen in a browser (waits for ASTRA's signal and the seed).

## SOL report — Phase 2: browser pass on real data, Test 15 screen side (2026-12-23)
- Own stack (db `muxai_test_sol`, kept), real API and worker, synthetic supplier, 420 routed requests. fa/en at
  1440 and 375: usage (six ranges, six groupings, time series), economics, three drawer tabs, routing Activity.
- Test 15, "Synthetic shared account 3": revenue 0.013984000, recognized 0.001070001, gross profit 0.012913999,
  margin 92.35%, utilisation 0.04 bps (7,748 of 2e9 tokens). DB rows, API and both screens agree.
- Fixed in own files: page and drawer overflow, quota cards in the drawer, table width, small amounts truncated to
  2 decimals, zero cost shown for an account with no term, unlabelled duplicate routing rows, narrow capacity tiles.
- web vitest 78 passed; typecheck, eslint and web build clean.
- Open (others): economics counts estimated attempts as "unknown usage" and leaves their tokens out, the usage
  route includes them (TERRA/VEGA); account without a term gets "0" costs instead of null (TERRA).

## SOL report — Phase 2: null cost for accounts without a term (2026-12-23)
- TERRA now sends `null` for purchase/landed cost and both targets; the screens test `landedCost === null` (not
  `termId`), render Unknown with a reason, and say why a target is missing when refunds exceed the cost.
- Estimated usage (after P2-5): economics and usage both use `SourceMark`, so no code change was needed.
- web vitest, typecheck and eslint on own paths clean. No browser run (not requested).

## SOL report — Phase 2: margin warnings on the Economics screen (2026-12-23)
- The margin card now lists breaches and warnings separately (heading, worded badge per row, tone), same columns,
  own empty states, fa/en. A response without `warnings` reads "not reported", not "none".
- web vitest 91 passed; typecheck and eslint on own paths clean. No browser run (not requested).

## SOL report — Phase 2: differences from the capacity record (2026-12-23)
- `capacityComparison` shown on account economics and the period summary: one sentence per non-zero figure (fa/en),
  nothing when all are zero or the field is absent; neutral block, not an alert.
- Economics unknown-usage labels now include attempts missing from billing; the usage screen keeps its own label.
- web vitest 102 passed (includes others' tests in the shared tree); typecheck and eslint on own paths clean. No
  browser run (not requested).

## SOL report — Phase 2: browser pass on the integration stack (2026-12-23)
- Walked overview (three tabs), usage, economics and the drawer on port 3000, fa/en, 1440/375: clean. Month figures,
  usage by pool, economics by supplier and one account checked against API and database rows: they agree.
- Fixed: economics capacity names active accounts that cannot serve (routing off, agreement not approved) and says
  it is counted by state; a zero recognized expense on a paid term is explained (whole days); margin dimension keys
  translated; quota table no longer scrolls on long names.
- Estimated, upper-bound and unrecorded attempts produced on own stack (port 3000 build predates the fixes).
- web vitest 104 passed; typecheck and eslint on own paths clean.
- Open: TERRA overview counts accounts that cannot route; LUNA overview shows the same counts and raw `cachedInput`.

## SOL report — Phase 2: server's not-in-service list, one unknown-usage rule (2026-12-23)
- Economics capacity renders the overview's `accounts.notInService` through LUNA's `NotInService` (labels and
  lenient schema reused); the browser-side serviceability derivation and its strings are removed.
- Unknown-usage label is the same on economics and usage. The differences-from-capacity-record block stays.
- web vitest 107 passed; typecheck and eslint on own paths clean. No browser run (port 3000 is the old build).

## SOL report — Phase 2: planning-rate form (model Sonnet 5.6, claude-sonnet-5-6)
Work completed: "Set planning rate" in the account economics view (new supply-analytics/planning-rate.tsx):
missing-rate warning with the action, form on createSupplyCostRateSchema, server refusals, shared step-up dialog,
read-only rate history; `?account=<id>` opens one account on the economics page; fa/en.
Tests: web 115/115, web typecheck and eslint clean. Browser pass on own stack (3111/4131/4132) in fa/en at 1440/375.
Integration stack: rejection `cost_unknown` present before publishing and gone after (then `margin`, sample figures).
My "SOL walk" accounts there have routing disabled and their pools paused.

## SOL report — economics page follows `?account=` links (model Sonnet 5.6, claude-sonnet-5-6)
Work completed: PerAccount selects and scrolls to the linked account while mounted, then removes `?account=`
so that the next click on the same link works too. 0.2.10 reason codes render (covered by the existing list test).
Tests: web 121/121, web typecheck and eslint clean; own-stack link walk en/fa at 1440/375, no page errors.

## SOL report — busy-month refusal and `(no rate)` rows (model Sonnet 5.6, claude-sonnet-5-6)
Work completed: cost-rate list and missing-rate warning treat the `(no rate)` row as no rate; plain en/fa sentence
for SUPPLY_EXPENSES_BUSY in the planning-rate form. Not mine: errors.json entry, PlanningRateNotice.
Tests: web 124/124, web typecheck and eslint clean. Stub tests only; no browser walk.

## SOL report — `(no rate)` beside stated rates (model Sonnet 5.6, claude-sonnet-5-6)
The marker now speaks only of the other models when its version also holds real rows; no missing-rate warning then.

## SOL report — planning-rate form: a rate belongs to a term (model Sonnet 5.6, claude-sonnet-5-6)
New start hint and term hint, next-term line, start-field refusal with the term's start date. Stubbed tests only.

## SOL report — D28/D29 media writes (model Sonnet 5.6, claude-sonnet-5-6)
D28: an upload is discarded when its job row cannot be written; a job that cannot be enqueued is marked NOT_QUEUED.
D29: the paid result is kept (no post-settlement release exists): storage and the final write are retried; never
reported FAILED once all files are stored. Tests: conflicts-files 11/11 x3, studio media 12/12, web green,
api typecheck and eslint clean.

## SOL report — D32 "another term covers this moment" (model Sonnet 5.6, claude-sonnet-5-6)
Planning-rate form tells the three start refusals apart by `details` and offers to select the covering term. Stubbed tests.

## SOL report — three supply-analytics polish items (model Sonnet 5.6, claude-sonnet-5-6)
Quota labels in words (fa/en); chosen term repeated under the select below `sm`; in fa the entered start is shown in
the Persian calendar; start refusals show date and time. No browser run or build (soak running).
`pnpm --filter @muxai/web test` 145/145, web typecheck and eslint on own paths clean.

## Phase 3 Wave 1: DeepSeek, Qwen, Kimi profiles and balance parsers (2026-12-24, model Sonnet 5.6, claude-sonnet-5-6)

- Added `supply/profiles/{deepseek,qwen,kimi}.ts`, `supply/parsers/{deepseek-balance,moonshot-balance,region}.ts`
  (exports `parseDeepSeekUserBalance`, `parseMoonshotUsersMeBalance`, `diagnoseRefusedKey`,
  `refusedInteractiveKey`), tests and fixtures under `packages/gateway/test/supply/{deepseek,qwen,kimi}/`
  and the shared `test/supply/wire.ts`. No vendor API was called.
- Gateway: typecheck and eslint clean; 457 of 458 tests pass, the 45 new ones included. The one failure is
  `native-adapters.test.ts` on the `zai` matrix entry (not a SOL path).
- Open for others: `refusedInteractiveKey` is not called by any adapter yet (NOVA); `free: false` on balance and
  connection check (no page says the call is free); all official profiles `REQUIRES_AGREEMENT`.
- Follow-up (D-P3-15, contracts 0.3.3): balance and connection check of `deepseek-api` and `moonshot-api` are
  `free: true` with the price list among the sources; `refusedKeyPrefixes` on the Alibaba pay-as-you-go profile and
  on `moonshot-api`; `refusedInteractiveKey(profile, apiKey)`; `MOONSHOT_ERRORS` exported for NOVA's
  `supply/metered.ts`. NOVA must pass the profile at `supply/contracted/adapter.ts:95`.

## Phase 3: Studio on contracted capacity (2026-12-24, model Sonnet 5.6, claude-sonnet-5-6)

- Added `apps/api/test/studio/contracted-supply.test.ts` (fixture on 4134, database `muxai_test_sol`). 5 of 5 pass,
  twice in a row, synthetic fixture only; eslint clean. No product defect found.
- `pnpm --filter @muxai/api typecheck` fails in `test/ops/live-smoke.test.ts` and `tests/live-smoke/gate.ts` (not SOL).
- Gap check (API-only capacity in Studio): `/api/studio/context` lists the model; the turn answers 503. The gateway
  exposes no eligibility by surface (`listModels(principal)`; `estimate` does not check it), so nothing was
  duplicated; NOVA change requested. `NO_ELIGIBLE_ROUTE` text (en, fa) now says what to do; test pins 503.
  `test/studio`: 77 passed, 1 skipped.
- Economics `MarginTable` shows `supply.margin.overflowRate` on a finding with `overflowRate: true`, with a test.
  Web: 196 of 196 tests, typecheck and eslint clean.
- Studio gap closed: context and media model lists use `listModels(principal, { surface: 'studio' })`; `unavailable`
  is carried in the DTOs, disabled with its reason in fa/en, and compare estimate answers `NO_ELIGIBLE_ROUTE`.
  `test/studio` 78 passed, 1 skipped; web 201 passed; `media.test.ts` is intermittently failing (3 of about 14 runs).
- Quota window `renews`: analytics table says "does not renew" for a bundle; fixtures carry the field; one new case.
- Quota table names who gave the last synchronized figure (supplier or manual), en and fa; fixtures carry overflowMetered and lastSyncSource.
- contracted-supply.test.ts builds its connections through the operator routes (one connection per agreement, account reference, seller-stop confirmation); 6 of 6, three times on a fresh muxai_test_sol.
- Routing chart reasons: account_reserve, overage_uncontrolled, overflow_cap (en, fa), with a test over ROUTE_REFUSAL_REASONS.
- Planning rate form takes metered overflow rates (account and per model), pre-filled from the rate in force; the rate table shows them or 'Not set'. en and fa tests.
- contracted-supply.test.ts restores the fixture route, the rate limit rules and switches its own connections off in afterAll; then slice.test.ts passes on the same database (6 + 24).
