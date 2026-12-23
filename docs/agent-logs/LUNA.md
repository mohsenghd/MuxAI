## LUNA report — Wave 1: brand, design system, bilingual shell, vertical-slice screens (2026-12-23)

Work completed: tokens/fonts/logo/favicon and base components in `packages/ui`; fa (default, RTL) / en (LTR)
routes with cookie persistence; typed API client; sign-in; app shell with role-aware navigation and DEMO badge;
Overview; API Access; Usage & Billing with top-up, pro forma invoice and bank reference; Admin Payments;
Models; read-only Settings; honest "not available yet" for every other navigation entry.

Tests executed: `pnpm --filter @muxai/ui typecheck|test` (9/9), `pnpm --filter @muxai/web typecheck|test` (9/9),
`pnpm exec eslint apps/web packages/ui --max-warnings=0` (clean), `NEXT_DIST_DIR=.next-luna pnpm --filter
@muxai/web build` (ok, 19 static pages). Screens verified against the mock only, never the real API:
70 screenshots in `docs/screenshots/wave1/`, no console errors or page overflow.

Re-run screenshots: build/start web on 3100 with `NEXT_PUBLIC_API_URL=http://localhost:3101`, run
`node apps/web/test/mock-api/server.ts`, then `node apps/web/test/mock-api/screenshots.ts`.

Traps: ORION/TERRA/NOVA keep extending DTOs; the mock parses fixtures with the contract and fails loudly on
drift. `next build`/`next dev` with a custom dist dir rewrites `next-env.d.ts` (restore to `./.next/`).
UI files with hooks need `'use client'`. Absolute `sr-only` elements in scroll tables need a `relative` wrapper.

Next (Wave 2): People (members, invitations), Settings (profile, password, sessions), key edit/rotate,
budgets, proof upload, InvoiceDto endpoint, reseller area, admin screens, landing and request access.
