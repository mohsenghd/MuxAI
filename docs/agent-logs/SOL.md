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
