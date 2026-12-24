# Phase 3 — plan, decisions, ownership, acceptance

Owner: ASTRA. Requirements: `docs/PHASE3_SPEC.md` (verbatim, wins over this file). Contracts:
`packages/contracts/src/supply-profiles.ts` (0.3.0). Phase 1 and Phase 2 rules in `CLAUDE.md` stay
in force. Start 2026-12-24T00:07Z, hard deadline 2026-12-25T00:07Z, freeze at 2026-12-24T20:00Z.

## 1. What is built

1. **Supplier profiles** — one allowlisted, versioned description per product of a seller
   (`SupplierProfile`). A profile is data read by fixed code. Registry:
   `packages/gateway/src/supply/profiles/`.
2. **One profile-driven capacity adapter**, provider kind `contracted_supplier`: chat, stream,
   connection check, failure classification, optional quota and balance snapshots. It is created
   only through Admin > Supply and always under an agreement.
3. **Two new metered kinds** on the ordinary Providers path: `zai` (GLM general API) and
   `moonshot` (Kimi Platform). `deepseek` and `qwen` exist and are verified against today's pages.
4. **Bundle and hybrid capacity** on the existing quota engine and expense book: a prepaid bundle
   that depletes, the overage-control gate, a separately authorized capped overflow.
5. **Usage synchronization**: supplier quota and balance snapshots against MuxAI's own count.
6. **Console**: Add Connection wizard, account panel, distribution preview.
7. **Fixture, smoke command, documents.**

## 2. Decisions (ASTRA)

- **D-P3-1 Metered and capacity never share an entry.** `zai`, `moonshot`, `deepseek`, `qwen` stay
  metered provider kinds under Providers. Capacity under an agreement is always a provider row of
  kind `contracted_supplier` whose options hold a `ProfileRef`; it cannot be created, edited or
  given credentials through the Providers routes, and its kind is not offered there.
- **D-P3-2 A credential known to the inventory cannot enter through Providers.** Setting
  credentials on an ordinary provider compares the Phase 2 identity fingerprint with the inventory
  and is refused (409) on a match. The answer names no account.
- **D-P3-3 Interactive-only products are profiles too**, with `commercialUse: INTERACTIVE_ONLY`
  (GLM Coding Plan, Alibaba Token Plan, Kimi Code): the wizard shows them as not connectable and
  says why, and the adapter refuses their documented endpoints. A negotiated product of the same
  vendor is a different profile with channel `NEGOTIATED_CAPACITY`.
- **D-P3-4 Nothing is invented.** A fact the vendor does not document is `null` in the profile and
  shown as missing. No guessed endpoint, model id, balance call or reset time. Each fact has a
  dated source.
- **D-P3-5 A balance is not a quota** (`SupplierBalanceReport`): shown, used for exposure and
  low-balance warnings, never turned into allowance. Amounts stay decimal strings in their
  currency; nothing converts them without an operator-set rate.
- **D-P3-6 Bundle-only needs the seller to stop (amended 00:34Z after VEGA's review).** MuxAI's
  own count cannot bound money where the seller charges automatically and reports nothing: use
  outside MuxAI, counting differences, a model the bundle does not cover and an expired bundle
  all bill without MuxAI seeing it. So for a connection in mode BUNDLE or FIXED whose profile
  says `AUTOMATIC_METERED` or `UNKNOWN`, `NO_SUPPLIER_HARD_STOP` stands, and blocks, unless one
  of these holds: (a) the profile says `HARD_STOP`; (b) an operator confirmed that the seller's
  own stop setting is on; (c) an operator confirmed, and the confirmation is still fresh, that
  the seller account holds a zero cash balance, no automatic recharge and no credit line, so
  the seller's refusal is the stop. Confirmations (b) and (c) are dated, audited, guarded by the
  second factor and expire (default 24 hours, at most 7 days). A positive balance is hybrid in
  fact: it needs the overflow authorization of D-P3-7 and a cap not below that balance. The
  other gaps still apply on top: a quota definition bounds every enabled model
  (`NO_BOUNDING_QUOTA`), a stale snapshot blocks and a snapshot is expected
  (`STALE_SNAPSHOT_ALLOWED`), the agreement states exclusive use (`NOT_EXCLUSIVE_USE`); where
  the seller reports no usage, `NO_SUPPLIER_USAGE_REPORT` is a standing warning shown beside the
  route. The gate runs at activation AND inside every reservation: a confirmation that expires
  takes the route out of service (`overage_uncontrolled`). A metered provider entry may not use
  the same seller account as a bundle-only connection. The console never calls a route safe
  while a gap stands.
- **D-P3-7 Hybrid is separately authorized.** Overflow needs the agreement clause, a cap in
  supplier-cost nano-USD and the second factor. The worst-case overflow cost of a request is held
  against the cap before dispatch; the actual metered cost is posted once at settlement. A request
  is never both prepaid and metered: the part beyond the bundle is metered, the rest is not; when
  the split is not known the usage is flagged for reconciliation (`OverageSplit: UNKNOWN`).
- **D-P3-8 A portal login is inventory only.** `AccessMethod: PORTAL_LOGIN_ONLY` stores no secret,
  can never leave setup and is shown as "Pending technical access" with what to ask the seller for.
- **D-P3-9 No billable probe.** Without a documented free call the check answers
  `VERIFICATION_PENDING`; activation rules are not relaxed for it.
- **D-P3-10 Live mode never loads a fixture profile** (`channel: SYNTHETIC`) and every live
  connection is created disabled.
- **D-P3-11 Research.** Public vendor documentation may be read (WebFetch). No vendor API host is
  called, no account is created, no key is used. Record URL and date for every fact.

## 3. Ownership (Phase 3 additions; everything else as in S03)

| Path | Owner |
|---|---|
| `packages/contracts/**` except `http/<domain>.ts` | ASTRA |
| `packages/gateway/src/supply/contracted/**` (adapter), `supply/profiles/index.ts`, `supply/profiles/glm.ts`, `supply/profiles/contracted-fixture.ts`, `supply/parsers/{usage,errors,index}.ts`, `packages/gateway/src/adapters/**`, `provider-matrix.ts`, `apps/api/src/domains/gateway/**`, `apps/api/src/domains/supply/routing/**` | NOVA (registry owner) |
| `packages/gateway/src/supply/profiles/{deepseek,qwen,kimi}.ts`, `supply/parsers/{deepseek-balance,moonshot-balance,region}.ts`, `packages/gateway/test/supply/{deepseek,qwen,kimi}/**` | SOL |
| `apps/api/src/domains/supply/inventory/**`, `supply-inventory.prisma`, every migration, the lockfile | ORION |
| `apps/api/src/domains/supply/capacity/**`, `supply-capacity.prisma`, `apps/api/test/supply/adversarial/**` | VEGA |
| `apps/api/src/domains/supply/economics/**`, `packages/billing/**`, `apps/api/src/domains/billing/**`, `supply-economics.prisma` | TERRA |
| `apps/web/src/features/admin/supply/**`, `apps/web/src/app/[locale]/(app)/admin/supply/**` (except usage, economics), `apps/web/messages/*/supply.json` | LUNA |
| `tests/fixtures/contracted-supplier/**`, `tests/fixtures/synthetic-supplier/**`, `tests/e2e/**`, `tests/live-smoke/**`, `scripts/**`, `docs/PROVIDER_MATRIX.md`, `docs/SUPPLIER_INTEGRATION.md`, `docs/RUNBOOK.fa.md`, guides | ATLAS |

One migration for the whole phase unless a second is unavoidable; ORION creates it after the
schema owners report their changes. No new dependency is expected; if one is needed it goes
through ORION.

## 4. Waves

- **Wave 0 (ASTRA):** spec in the repository, baseline, contracts 0.3.0, this plan.
- **Wave 1 (six at once):** NOVA adapter + registry + GLM slice; SOL DeepSeek, Qwen, Kimi; ORION
  connection API and migration; VEGA bundle, overage gate, synchronization; TERRA bundle and
  overflow accounting, three-way reconciliation; ATLAS fixture and smoke command.
- **Wave 2:** LUNA wizard, account panel, distribution preview (starts when ORION's DTOs exist);
  NOVA distribution preview and draining; ATLAS browser journeys and documents.
- **Wave 3:** VEGA attacks everything; fixes; full gate; ASTRA's own acceptance; handoff.

Gates: T-G1 contracts and baseline; T-G2 GLM bundle vertical slice end to end against the fixture;
T-G3 all four families and the contracted path with wire tests; T-G4 console journeys in both
languages; T-G5 full gate, regression, final acceptance.

## 5. Acceptance map (spec "Independent acceptance")

| # | Check | Owner | ASTRA's own check |
|---|---|---|---|
| A1 | Wire-contract tests per product: success, stream, usage, timeout, invalid credential, 429, malformed | NOVA, SOL | run, read fixtures for secrets |
| A2 | Live mode never references a fixture | NOVA, ORION | live-mode boot on an empty database |
| A3 | GLM bundle: sufficient, exact depletion, partial coverage, overage risk, stale snapshot, two requests for the last quota, overflow disabled; approved cap with concurrent clients | VEGA, TERRA | over HTTP against the fixture |
| A4 | DeepSeek multi-currency balance, cache categories, missing balance; Qwen region match and mismatch, interactive product refused; Kimi balance, interactive credential refused | SOL | run |
| A5 | Wizard with synthetic data in fa and en; request through the real API; authorized Studio flow | LUNA, ATLAS | browser |
| A6 | Two accounts and a shared group: 100 + 100 with group cap 120 → at most 120, also concurrent | VEGA | over HTTP, supplier's counter as witness |
| A7 | 50/30/20 weights, suspension, expiry, reset, unknown quota, no cross-workspace access, failover without double charge | NOVA, VEGA | over HTTP |
| A8 | Journal, customer charge and supplier usage reconciled independently; $120 term, $230 revenue → $110 and 47.83 % | TERRA | recompute from rows |
| A9 | Regression: existing suites, typecheck, build, browser journeys | all | full gate |
| A10 | Live smoke command: off by default, owner authorization, approved profile, hard shared budget | ATLAS | read the code, run refused |

## 6. Reporting

Each engineer's report states, per capability it touched, three separate statuses: direct official
API, negotiated capacity, synthetic. "Verified live" stays empty until a real route was checked
against the seller's own billing or usage evidence.

## 7. Additions after the first draft

- **D-P3-12 A negotiated connection is called only at an address on its approved agreement.** A
  profile of channel `NEGOTIATED_CAPACITY` without regions takes its base address from the
  agreement record (`approvedOrigins`, https only), which is approved with the second factor.
  Changing the list needs a new approval. The operator never types a free address into a
  connection.
- **Parser signatures** (pure functions, no I/O): balance parsers
  `(raw: string, reportedAt: string) => Supported<SupplierBalanceReport>`; a malformed body gives
  `{ supported: false, reason: 'malformed_response' }`. Amounts are taken from the raw text so
  that a JSON number never passes through a float.
- `SupplyDirectoryPort.credentialInInventory` (contracts 0.3.0) backs D-P3-2: ORION implements,
  NOVA calls it from the Providers credential path.
- **D-P3-13 Two levels of overflow limit.** The agreement's `overflowCap` is the authorization
  and the ceiling: all accounts, whole life of the agreement, raised only by a new approval. The
  capacity engine's caps per account or group (with a period) are operating limits that can only be
  tighter; both are enforced before dispatch.
- **D-P3-14 Access method and commercial mode belong to the connection** (one product of one
  seller under one agreement); its accounts show them. A purchase delivered with a portal login
  only is its own connection.
- **D-P3-15 An unpriced account query counts as free.** A balance, identity or usage-report call
  that the seller documents as part of its API and that its price list does not charge for is
  marked `free: true`, with the price list among the profile's sources and a note that says so.
  It may then serve as the connection check and for synchronization. An inference endpoint is
  never used as a check.
- Refused key prefixes are profile data (`refusedKeyPrefixes`, contracts 0.3.3), tied to the
  seller of the profile, not to a model family: a model name does not identify the seller.
- **D-P3-16 Where the seller has no free check, an operator's attestation is not a pass.** The
  account may be put in service by hand only with the second factor, an audited reason and a
  reference to the evidence (the authorized live smoke run, or the seller's written
  confirmation). Its connection check stays `VERIFICATION_PENDING` and the console says "not
  checked by MuxAI; attested by an operator on <date>". Nothing shows it as verified, and no
  billable request is ever sent as a check (D-P3-9).
- **D-P3-17 A split is known only when nothing open can still change it** (ASTRA, 2026-12-24T05:27Z,
  after VEGA's reproduction). While another request still holds part of the prepaid amount, the
  part of a settling request between the free room and that held amount may have been served
  from the bundle or metered: the seller decides by arrival, MuxAI cannot see it. Such a request
  is `UNKNOWN`, its worst case stays open on the cap, and it goes to reconciliation. It is never
  booked as `KNOWN` metered. The same holds for a request sent beyond a limit whose room came
  later (next window, top-up, rolling use that aged out). The price is more `UNKNOWN` requests
  while a bundle runs out under concurrent load; the cap is never understated.
- **D-P3-18 No metered overflow without a computable worst case** (ASTRA, 2026-12-24T06:42Z, after
  VEGA's review). Where the seller goes on charging beyond a limit — a quota definition marked
  `overflowMetered`, or a HYBRID account with a cap whose seller has no documented hard stop — and
  no worst case can be held on a cap (the metered rate, or a price for a kind of usage the request
  bills, is missing), the account serves nothing: `overage_uncontrolled` in every reservation, also
  for a request that fits, and gap `NO_OVERFLOW_RATE` at activation and in the Service tab
  (contracts 0.3.12). A confirmed seller stop does not override a definition that says the seller
  charges on; a metered group limit therefore takes the bundle-only accounts of that group out of
  service until a worst case can be held. D-P3-17 extended: what a request still in `RECONCILE` is
  counted with is open like a hold. Known limit kept: a definition marked metered while an unpriced
  request is already on its way, and reservations made before this rule was deployed, can still
  end as `UNKNOWN` without a row on any cap; the operator states the cost and it is booked on the
  request, not on a cap.
