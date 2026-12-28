# Integrating a supplier

**No real supplier is integrated or verified live.** The owner reports agreements with independent
suppliers to distribute subscription capacity through MuxAI keys; none has been entered into this
installation as an agreement record, and no seller's technical specification (address,
authentication, models, usage report, reset, overage rule) has been given to the build. No
seller-specific negotiated integration has been tested. No seller's
API was called. Profiles of some official products were written
from their public documentation ([PROVIDER_MATRIX.md](PROVIDER_MATRIX.md)); that is not an
integration. The capacity sources that work today are local synthetic fixtures
(`tests/fixtures/synthetic-supplier`).

## Rules that decide whether a supplier can be used at all

- Capacity is used only under an approved agreement that covers the request.
- Only supplier-documented programmatic credentials: `API_KEY`, `OAUTH_CLIENT`, `SERVICE_ACCOUNT`
  or `DOCUMENTED_TOKEN`. Never a portal password, browser session, cookie or copied token.
- Never to get around a supplier's limit or enforcement decision.
- A product limited to a person's interactive use (consumer and coding plans) is never routed,
  whatever agreement record exists.
- One account at the supplier is one subscription in MuxAI. A key belongs to one subscription only;
  several keys of one account never add capacity.
- If a supplier offers no programmatic interface, its capacity cannot be integrated.

## Independent seller setup without a code change

Use **Admin → Supply → Connections → Add connection → Contracted supplier** for a seller
whose written terms permit distribution and whose API exactly matches `contracted-chat-v1@1`.
The seller must accept a Bearer API key at `POST /v1/chat/completions` and return OpenAI usage
in responses and the last streamed chunk. Use the official product for a direct vendor API.

1. Record the seller, rights, customer scope and exact HTTPS origin on the agreement. Approve
   it. Enter the public hostname with no path or trailing slash. The preset excludes literal IPs,
   local names and known official endpoints.
2. Choose the contracted chat preset and the actual FIXED, BUNDLE or HYBRID terms. Create
   disabled. Explicitly map the allowed catalogue models to the seller's exact model IDs.
3. Add one subscription per seller account and record its reference, credential, term, quotas,
   planning rates and reset rules. Keys on the same account share one allowance.
4. Verification stays pending without an independently documented check. Record evidence using
   the attestation flow. No balance or quota is fetched. Follow the overage controls below.
5. Preview distribution locally. A real pilot needs separate authorization, a cost ceiling
   and comparison against supplier usage and invoice. Demo mode never calls a remote supplier.

For other paths, authentication schemes, usage formats or automated seller checks, add a reviewed
profile or adapter. A portal login alone stays in inventory.

## Supplier profiles

A **profile** describes one product of one seller: where it is called, which credential it takes,
what its answers look like, and what the seller's documents say about quota, overage and permitted
use. The type is `SupplierProfile` in `packages/contracts/src/supply-profiles.ts`.

- It is an allowlisted file in `packages/gateway/src/supply/profiles/`, versioned and reviewed like
  any other code. A changed fact raises the version; a connection keeps the version it was made
  with.
- It is data read by fixed code: no script, no executed template, no free-form path, no browser
  session, no portal password. The header scheme (`AUTHORIZATION_BEARER`, `X_API_KEY`, `API_KEY`)
  and the response parsers are chosen from fixed lists.
- The address comes from the profile's regions or, for a negotiated product without one, from the
  `approvedOrigins` of the agreement (https only, approved with the second factor; changing the
  list needs a new approval). An operator never types a free address.
- A fact the seller does not document is `null` and shown as missing. No guessed endpoint, model
  id, balance call or reset time. Every fact has a dated source.
- Channel: `OFFICIAL_API`, `NEGOTIATED_CAPACITY` or `SYNTHETIC`. Live mode never loads a synthetic
  profile.
- A model name does not identify the seller: an agreement is with the seller of the profile.

The one adapter that reads profiles (provider kind `contracted_supplier`) is used
only through Admin > Supply and always under an agreement. Pay-as-you-go use without an agreement
record stays an ordinary provider kind under Providers (`zai`, `moonshot`, `deepseek`, `qwen`).
In demo mode no seller outside this computer is ever called.

The Providers section refuses:

| Refusal | When |
|---|---|
| 409 `MANAGED_UNDER_SUPPLY` | Changing a contracted connection, its credentials, routes or costs |
| 409 `CREDENTIAL_BELONGS_TO_SUPPLY` | Storing a key that the supply inventory knows |
| 400 `INTERACTIVE_PLAN_KEY` | Storing a key of an interactive-only plan |

## What a new seller must provide

Collect all of these before any engineering. An item the seller cannot give stays `null` in the
profile and limits what the connection may do; without items 1 to 3 there is no connection.

| # | Item | Content | Where it goes |
|---|---|---|---|
| 1 | Written authorization | Signed; API distribution and/or Studio use, sharing between customers, permitted customers, data requirements, start and end; exclusive use through MuxAI or not; overflow and its ceiling | Agreement record; `documentRef` at approval |
| 2 | Actual seller and product | Legal or trade name, product or SKU as on the seller's documents, channel, permitted commercial use | Profile; agreement product reference |
| 3 | Integration specification | Base URL(s) and regions, chat path, request, response and stream formats, header scheme, model ids, with a source for each | Profile; approved origins |
| 4 | Credentials | Documented type; what one key covers; the account's own reference; key prefixes of interactive products; rotation and revocation | Credential and account reference; `refusedKeyPrefixes` |
| 5 | Commercial mode and bundle | Unit, amount, price, validity; reset rule or "never" | Commercial mode, terms, quota definitions |
| 6 | Overage behaviour | Refuses when used up, or charges on; any switch to stop it; the prices | `overage`, `supplierHardStopAvailable`, overflow authorization |
| 7 | Usage and quota reporting | Usage in the answer and stream; quota, balance and identity calls; whether each is free | Profile endpoints and parsers |
| 8 | Error answers | Wrong credential, expired term, unknown model, rate limit, used-up quota (whose, until when), policy refusal | Profile error rules |
| 9 | Commercial terms and data handling | Price, currency, term, renewal, refunds; retention, training use, region | Terms, expenses, cost rate, data requirements |

## Adding a seller's product

1. Put the documents of items 1 to 9 on file, outside this repository.
2. Write the profile file with the facts and their sources. Missing facts are `null`.
   A call may be marked `free: true` when the seller documents it as part of its API and its price
   list does not charge for it, with the price list among the sources and a note that says so
   (D-P3-15). An inference endpoint is never used as a check.
3. Choose parsers from the fixed sets (`supply-profiles.ts`):

   | Function | Parsers |
   |---|---|
   | Usage | `openai_usage`, `deepseek_usage` |
   | Errors | `openai_error`, `zai_error`, `dashscope_error`, `moonshot_error` |
   | Balance | `deepseek_user_balance`, `moonshot_users_me_balance` |
   | Quota | `synthetic_quota_v1` |
   | Identity | `synthetic_account_v1` |

   An answer of another shape needs a new parser in code, reviewed like any other code.
4. Write a wire-contract test from the seller's documented samples, without secrets: success,
   stream, usage, timeout, invalid credential, 429, malformed answer. Examples:
   `packages/gateway/test/supply/{deepseek,qwen,kimi}/`.
5. Register the profile in the registry and add its rows to the provider matrix.
6. Run the gateway tests (`pnpm --filter @muxai/gateway test`) and the full gate of `CLAUDE.md`.
7. Do the onboarding below and the acceptance run of the profile: routing simulator, one authorized
   test request, comparison with the seller's own usage or billing page. Only then call the route
   verified live.

## Onboarding in the console

Operator work, in order, under **Supply**; routes are under `/api/admin/supply`
(see [the contract](../packages/contracts/src/http/supply.ts)). Steps marked (2FA) ask for a fresh
second-factor code when the operator has one enrolled.

1. **Suppliers**: add the supplier and the agreement with exactly the permissions of item 1; submit;
   approve with the document reference (2FA). A working connection is not an approval.
2. **Connections**: choose the profile, the commercial mode and access method
   (they belong to the connection: one product of one seller under one agreement), region or
   approved origin, and map the models (2FA). A new connection is switched off.
3. Add the plan and the account (**Subscriptions**) on that connection. Record the seller's own
   account reference. Where the profile says that all keys of one account share one allowance,
   routing cannot be switched on without it (409 `REFERENCE_MISSING`), and one supplier and
   reference belong to one live account (`REFERENCE_TAKEN`).
4. Set the credential (2FA). It is write-only and stored encrypted.
5. Record the term and its price; record other costs as expenses (2FA).
6. Define every limit the supplier states (quota definitions). An account without one never routes.
7. Publish a cost rate (2FA). Without one the margin guard does not use the source.
8. Check the connection (below), move the account to ACTIVE, add it to a pool, enable routing, and
   switch the connection on (2FA).
9. Try the routing simulator, or the pool's preview of 100 requests
   (`POST routing/preview-distribution`): neither reserves nor sends anything. Then compare the
   first served requests with the supplier's figures.

## Refusals an operator can meet

| Code | Cause | Remedy |
|---|---|---|
| `INTERACTIVE_PLAN_KEY` | A Providers entry was given a key with a documented interactive-plan prefix, for that seller's provider kind or address | Use a key of an API product |
| `INTERACTIVE_PLAN_ADDRESS` | A Providers entry was created, edited, given a key or enabled with the address or host of such a plan | Use the address of the API product |
| `PROVIDER_CREDENTIALS_UNREADABLE` (503) | One stored provider key cannot be decrypted, so MuxAI cannot rule out that the new supply key is the same one. No supply credential can be stored | Enter or remove that key under Providers |
| `CREDENTIAL_OF_PROVIDER` | The key is already stored under Providers | One key is never a provider key and a supply key at once: remove it there, or use another key |
| `CREDENTIAL_BELONGS_TO_SUPPLY` | A key known to the supply inventory was entered under Providers | Use it under Supply only |
| `CONNECTION_NOT_RECORDED` | A contracted provider row has no connection record; it serves nothing | Make the connection under Supply > Connections |
| `ADDRESS_NOT_ALLOWED` | The address is on neither the profile nor the agreement; or an approved origin is loopback, private, link-local, a metadata address or a host of an interactive plan (origins are https only) | Put the seller's documented address on the agreement and approve again, or choose the profile's region |
| `REFERENCE_MISSING` | All keys of the seller account share one allowance and no account reference is recorded | Record the reference as the seller shows it, then switch routing on |
| `REFERENCE_TAKEN` | A live account already has this reference, or had it | Use that account; several keys are never several capacities |
| `MANAGED_UNDER_SUPPLY` | A contracted connection was changed through Providers | Change it under Supply |
| `PENDING_TECHNICAL_ACCESS` | A portal login only | Ask the seller for a documented programmatic credential and specification |
| `OVERAGE_CONTROL` | The seller may charge beyond the bundle and nothing stops it; the gaps are listed with the refusal | See "Bundles and use beyond them" |

Reasons a route is refused (shown by the routing simulator, `POST routing/simulate`):

| Reason | Cause | Remedy |
|---|---|---|
| `account_reserve` | Serving would eat into the reserve of the account or the pool | Wait for running requests or the next window, or lower the reserve |
| `margin` | The planning rate of the account is above what the model's price list allows; the simulator names unit, rate and limit | Correct the planning rate or the price list |

A reference is compared after Unicode compatibility folding (NFKC), with invisible characters
removed, spaces collapsed and case ignored; it is stored as entered. It is unique per MuxAI supplier
**and** per seller of the profile, so a second supplier record does not free it, and a former
reference of a live account stays taken.

The drain view of a pool says why an account takes no new request: `ROUTING_DISABLED`,
`ACCOUNT_STATE`, `NO_ACTIVE_POOL`, `HOLD`, `CONNECTION_DISABLED` or `NO_ACTIVE_MODEL`.

## Connection check

The check only calls a free, documented endpoint. It never sends a billable request. It proves
connectivity, not authorization.

| Status | Meaning |
|---|---|
| `VERIFIED` | A free call answered for this credential |
| `VERIFICATION_PENDING` | The seller documents no free check. **Not a pass** |
| `NOT_CONFIGURED` | No credential, no address or an incomplete profile reference |
| `PENDING_TECHNICAL_ACCESS` | A portal login only: nothing stored, nothing called |
| `INVALID_SECRET` | The credential was refused |
| `INVALID_SECRET_OR_REGION` | Refused where keys are bound to regions: the key may be of another one |
| `TERM_EXPIRED` | The seller says the term is over |
| `INSUFFICIENT_BALANCE` | The account has no balance or package left |
| `RATE_LIMITED` | Too many requests; try later |
| `SHARED_QUOTA_EXHAUSTED` | A quota shared with others is used up |
| `PRODUCT_NOT_PERMITTED` | An interactive-only product or its key |
| `UNKNOWN_UPSTREAM_RESULT` | Timeout or unreadable answer: nothing is concluded |

### "Verification pending": the authorized, isolated test

Where there is no free check (today: Z.ai and Alibaba Cloud), the automated check does not move the
account on. To establish that the credential works:

1. The owner authorizes one test, by name, for that day.
2. Outside customer traffic, send a synthetic prompt with a hard budget: the live smoke command
   below, where the profile publishes its address. It does not cover a negotiated address.
3. Compare with the seller's own usage or billing page and keep the evidence.
4. Put the account in service by hand (D-P3-16): `POST accounts/:id/transition` with `to: READY`,
   an audited reason and `attestation` (`evidence`: `LIVE_SMOKE_RUN` or `SELLER_CONFIRMATION`, and a
   `reference` to it); it needs the second factor. It is offered only where the profile documents no
   free check and none has answered.

This is an attestation, not a pass. The connection check stays `VERIFICATION_PENDING`, the console
says "not checked by MuxAI; attested by an operator on <date>", and nothing shows the account as
verified.

A billable health probe is never substituted and a check is never faked.

## Bundles and use beyond them

MuxAI's own count cannot bound money where the seller charges on by itself and reports nothing:
use outside MuxAI, counting differences, a model the bundle does not cover and an expired bundle
all bill without MuxAI seeing it. So **bundle only** (mode `BUNDLE` or `FIXED`) needs the **seller**
to stop (D-P3-6). On a product that charges on, or does not say
(`AUTOMATIC_METERED`, `UNKNOWN`), activation is refused unless one of these holds:

- (a) the profile says `HARD_STOP`;
- (b) an operator confirmed that the seller's own stop setting is on;
- (c) an operator confirmed, and the confirmation is still fresh, that the seller account holds a
  zero cash balance, has no automatic recharge and no credit line, and is used by nothing outside
  MuxAI, so the seller's refusal is the stop.

Confirmations (b) and (c) are dated, audited, ask for the second factor and expire: 24 hours by
default, 7 days at most, counted from the time the figures were read. A later balance report of the
seller with a nonzero figure ends (c), and an operator can withdraw a confirmation
(`POST accounts/:id/overage/confirmations`, `.../overage/withdraw`). Each shows who recorded it
(`createdBy`: the name, or only the ID when the name is unknown). A positive cash balance is
hybrid in fact: it needs the overflow authorization below and a cap not below that balance.

**Z.ai API usage bundle.** The public product uses the bundle first and then charges pay as you go
automatically, and no page read names a switch or a usage call. It therefore **cannot be activated
bundle-only without (b) or (c)**; (b) exists only if Z.ai gives the account such a setting.

The other gaps apply on top. Activation is refused (`OVERAGE_CONTROL`, with the gaps listed) while a
blocking one stands:

| Gap | Meaning |
|---|---|
| `NO_SUPPLIER_HARD_STOP` | The seller charges beyond the bundle and none of (a) to (c) holds |
| `NO_BOUNDING_QUOTA` | An enabled model has no quota definition that bounds it |
| `NO_OVERFLOW_RATE` | The seller charges beyond a limit and no metered rate (or no price for a kind of usage the model bills) is on file, so no worst case can be held. The account serves nothing. Enter it in **Set planning rate** (account or per-model overflow rate), or archive a wrongly marked quota and add it again unmarked; confirming the seller's stop does not help |
| `STALE_SNAPSHOT_ALLOWED` | The bounding quota lets requests through on a stale snapshot, or expects none |
| `NOT_EXCLUSIVE_USE` | The agreement does not say the seller account is used through MuxAI only |
| `NO_SUPPLIER_USAGE_REPORT` | Standing warning, shown beside the route: the seller reports no usage, so MuxAI's count and the operator's manual confirmation are the only evidence |


The gate runs at activation **and inside every reservation**: when a confirmation expires, the
route goes out of service (`overage_uncontrolled`). The request's worst case is reserved before
dispatch. A metered Providers entry may not use the same seller account as a bundle-only
connection: MuxAI refuses a key that the supply inventory knows, but it cannot recognize another
key of the same seller account, which is why the confirmation states that there is no other use.
The console never calls a route safe while a gap stands.

**Hybrid** (overflow allowed) needs, separately: the overflow clause of the
agreement, a cap in supplier-cost money and the second factor. There are two limits (D-P3-13): the
agreement's `overflowCap` is the authorization and the ceiling for all its accounts over its whole
life, raised only by a new approval; caps per account or group, with a period, are operating limits
that can only be tighter. Both are enforced before dispatch. The metered overflow rate is needed as
well (**Set planning rate**, with "The seller charges for use beyond the prepaid amount"; the rate
table shows "Not set" where it is missing); without it the account serves nothing (D-P3-18). The worst-case overflow cost is held
against the cap; the actual cost is posted once. A request is never both prepaid and metered; where
the split is unknown, as for a request that crosses the end of the bundle, nothing is booked until
an operator states the supplier's cost.

As a bundle runs out, requests whose split cannot be known are flagged `UNKNOWN`: their worst case
stays held against the cap (`open` in `accounts/:id/exposure`), the doubtful part is counted on the
bundle too, and the account's three-way reconciliation says `INCOMPLETE` with `openRequests`. Under
concurrent load more requests end up here, by design (D-P3-17;
[QUOTA_MANAGEMENT.md](QUOTA_MANAGEMENT.md#where-a-metered-overflow-is-possible)). The operator closes each with the seller's bill: **Financial
reports** (`/admin/reports`), tab **Reconciliation**, list **Usage to reconcile**, button **State
the cost** (`POST /api/admin/billing/reconciliation/usage/:id/resolve`, second factor). In the lead's
run on the synthetic fixture 215 requests were served, the seller billed 98,050 nano-USD and 3
requests stayed open with 1,410 held; after resolving, both books said 98,050. That run predates
D-P3-17, which makes more requests `UNKNOWN` in the same situation.

A request that the invoice holds as `UNKNOWN` while the capacity engine had closed it as all prepaid,
or never opened it, is closed the same way: the stated cost is booked on the request and nothing
moves on the cap.

For a lost request, resolve the capacity reservation first and then state the cost
([QUOTA_MANAGEMENT.md](QUOTA_MANAGEMENT.md#the-reconcile-state)).
Until then the cost is refused with 409 `CAPACITY_IN_RECONCILE` (details `reservationIds`), and
nothing is booked. Resolve the reservation under **Incidents**, list **Attempts awaiting
reconciliation**.
For a request without a metered rate the list shows no worst case and takes the stated cost without
a second confirmation.

Caps: `/api/admin/supply/overflow-caps`.

A **balance** (DeepSeek, Kimi) is not a quota: it is shown and used for warnings, never turned into
allowance, and nothing converts its currency. The worker reads it every 600 s where the profile
documents a free call, and operators are told when it falls below a threshold they set
([QUOTA_MANAGEMENT.md](QUOTA_MANAGEMENT.md#seller-balances)).

## Pending technical access

A seller that issues only a portal login is inventory only (D-P3-8): no secret is stored, the
connection can never leave setup, and it is shown as "Pending technical access".
Ask the seller for: a documented programmatic credential, the API address and specification, and
the items of the table above. A later delivery of a portal login only is its own connection.

## Known limits

- Look-alike letters of another script count as another reference.
- A reference rests on the operator's word; MuxAI cannot ask the seller.
- A second key of a seller account entered under Providers is not recognized unless the inventory
  knows that key.
- An account moved to a connection of another seller forgets its earlier seller.
- The China platform hosts (`open.bigmodel.cn`, `api.moonshot.cn`) are not in the registry, so plan
  addresses and plan keys there are not recognized.
- The model list does not ask the quota engine.
- A model switched off in the catalogue itself (not on the connection) does not stop requests that
  are already past their check, and is not named as a drain stop cause.
- For units the gateway cannot convert (credits, a seller's own units) the capacity engine can
  refuse what the planner accepted.
- `https://api.z.ai` is accepted as an approved origin because the ordinary API shares the host with
  the Coding Plan; the adapter checks the full address at call time.
- The account list reads the capacity view account by account.
- A seller invoice can require manual reconciliation even when dispatch looked prepaid. New
  settlements account for the supplier cost against applicable caps. Closed historical entries
  have not been backfilled. Accounts with metered overflow require a profile before activation.
- A single unpriced kind of usage (an image, for example) is found only when a request arrives.
- A quota's "charges beyond this limit" marking cannot be changed; archive it and add it again.
- Publishing a new rate replaces the full card. Review the prefilled active version, including
  model scope, stated prices, incremental fees and metered rates, before publishing.
- After several lost requests on one bundle more requests are `UNKNOWN` than strictly needed (the
  safe side).

## Live smoke command

`pnpm smoke:live` checks by hand that a seller answers a synthetic prompt. It can spend money, is
off by default and is part of nothing (not start, verify, tests or CI); it has not been run against
any seller. All of this must hold: `MUXAI_LIVE_SMOKE_AUTHORIZATION=<profileId>:<today, UTC>`;
a profile that is neither synthetic nor interactive-only, with a published https address; an
`agreementReference` for agreement-only products; a budget above zero and at most 1 USD with both
prices; `MUXAI_LIVE_SMOKE_API_KEY`; not in CI. One budget covers all requests and retries. Every
call goes through MuxAI's own gateway adapter in live mode; its tests run that adapter against a
faked connection, not against a seller. Details:
[tests/live-smoke/README.md](../tests/live-smoke/README.md).

## Adapter development

A seller whose protocol no profile can describe needs its own adapter. Start from
`packages/gateway/src/supply/adapter-template.ts` (`SupplySourceAdapter`, it refuses every call
until filled in). An adapter only talks to the supplier; agreements, quotas, reservations, cost,
health and reconciliation are platform services. Keep the source of every answer in the file
header, keep error `detail` a stable code (never the supplier's text or a credential), set
capability flags to `false` unless documented, write contract tests from documented samples, and
label it "implemented but unverified" until a real request has been compared. Default failure
classes by status are in `supply-adapter.ts`.
