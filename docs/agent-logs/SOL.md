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
