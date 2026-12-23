# Integrating a supplier

**No real supplier is integrated.** No contract, credential or documentation of any real supplier
was available, and no real supplier was contacted. The only working capacity source is the
synthetic supplier (`tests/fixtures/synthetic-supplier`), a local fixture that imitates a
subscription supplier and runs in demo mode and tests only. It proves the platform's behaviour, not
that any real supplier behaves this way.

## Rules that decide whether a supplier can be used at all

- Capacity is used only under an approved agreement that covers the request.
- Only supplier-documented programmatic credentials: `API_KEY`, `OAUTH_CLIENT`, `SERVICE_ACCOUNT`
  or `DOCUMENTED_TOKEN`. Never a portal password, browser session, cookie or copied token.
- Never to get around a supplier's limit or enforcement decision.
- One account at the supplier is one subscription in MuxAI. A key belongs to one subscription only;
  several subscriptions behind one key are one account with several terms and quota definitions.
- If a supplier offers no programmatic interface, its capacity cannot be integrated.

## What a real supplier must provide

Collect all of these before any engineering. An empty row blocks the integration.

| # | Item | Content | Where it goes |
|---|---|---|---|
| 1 | Written authorization | A signed document that allows use through this platform: API distribution and/or Studio use, sharing between customers, permitted customers or segments, data requirements, permitted routing, start and end | Agreement record; `documentRef` at approval |
| 2 | Integration specification | Base URL, API version, operations, request and response formats, streaming, with a source document for each | Adapter |
| 3 | Programmatic credentials | Documented type and header; what one key covers (one account or several subscriptions); the account's own reference; rotation and revocation | Credential and supplier account reference of the account |
| 4 | Quota and usage endpoints | Windows, units, scopes (account, group, contract), reset times; a usage report if any, and whether usage is in each answer | Quota definitions; `quotaReport`, `usageInResponse` |
| 5 | Enforcement semantics | The exact answers for: wrong credential, expired term, policy restriction, unknown model, exhausted quota (whose, until when), too many parallel requests | `classifyFailure` |
| 6 | Connection check | A free call that proves the credential works, or a statement that there is none | `nonBillableHealthCheck` |
| 7 | Commercial terms | Price, currency, term, renewal and cancellation, refunds, fees per use, allowance | Terms, expenses, cost rate |
| 8 | Data handling | Retention, training use, region | Agreement data requirements |

## Onboarding checklist

Operator work, in order. Screens are under **Supply** in the operator console; the routes are under
`/api/admin/supply` (see [the contract](../packages/contracts/src/http/supply.ts)). Steps marked
(2FA) ask for a fresh second-factor code when the operator has one enrolled.

1. Items 1 to 8 above are on file, outside this repository.
2. An adapter exists and passes contract tests (next section).
3. **Suppliers**: add the supplier; add the agreement with exactly the permissions of item 1;
   submit it; approve it with the document reference (2FA). A working connection is not an approval.
4. Add the plan, then the account (**Subscriptions**), choosing the technical connection (provider).
   One account per account at the supplier (per key), with the supplier's own reference for it.
5. Set the credential (2FA). It is write-only and stored encrypted. A key that another subscription
   has, or had, is refused; only an archived account's key can be taken over, with a reason
   ([what the operator sees](operations.md#supplier-accounts-and-their-keys)).
6. Record the term and its price (**Record purchase or renewal**). Record other costs as expenses (2FA).
7. Define every limit the supplier states (quota definitions). An account without one never routes.
8. Publish a cost rate (2FA). Without one the margin guard treats the source as cost unknown and
   does not use it.
9. Verify the account (connectivity only), move it to ACTIVE, add it to a pool, enable routing.
10. Check with the routing simulator, which reserves and sends nothing.
11. Compare the first served requests with the supplier's own figures (usage screen, account quota,
    economics). Only then call the adapter verified.

## Adapter development guide

Start from `packages/gateway/src/supply/adapter-template.ts`. It implements `SupplySourceAdapter`
(`packages/contracts/src/supply.ts`) and refuses every call until filled in.

An adapter only talks to the supplier through the documented interface. Agreements, quotas,
reservations, cost, health and reconciliation are platform services; an adapter implements none.

Answer these from the supplier's documents first, and keep the source of each answer in the file
header: (1) base URL, API version; (2) credential type and header, per account or agreement;
(3) request, response, streaming, where usage is reported; (4) the error answers of item 5 above;
(5) the free connection check and the usage report.

Then:

1. Copy the file to `<supplier>.ts`.
2. Propose a `ProviderKind` in the contracts and add a provider matrix entry with its sources.
3. Implement `chat` (and `embed` or `media` only if documented), `validateConnection`,
   `quotaSnapshot` (only if documented) and `classifyFailure`.
4. Set the four capability flags (`quotaReport`, `accountInfo`, `usageInResponse`,
   `nonBillableHealthCheck`). All are `false` in the template; `false` is the safe answer.
5. Register it in `apps/api/src/domains/gateway/adapters.provider.ts`.
6. Write contract tests from the supplier's documented samples. Error `detail` must be a stable
   code, never the supplier's message or body, and never anything containing a credential.
7. Label it "Implemented but unverified" until a real request has been served and compared.

Default failure classes by status (`supply-adapter.ts`); override them where the supplier's
documentation says otherwise:

| Answer | Class |
|---|---|
| 401 | `AUTHENTICATION` |
| 402 | `SUBSCRIPTION_EXPIRED` |
| 403 | `POLICY_RESTRICTION` |
| 404 | `UNSUPPORTED_MODEL` |
| 429 | `CAPACITY_UNAVAILABLE` (the adapter must say `QUOTA_EXHAUSTED` itself) |
| not configured | `INVALID_CONFIGURATION` |
| timeout | `NETWORK_TIMEOUT` |
| other upstream failure | `TEMPORARY_UPSTREAM` |

The synthetic adapter (`synthetic-subscription.ts`) is a worked example against the fixture's
protocol, described in
[its README](../tests/fixtures/synthetic-supplier/README.md).

## Missing information per supplier

No real supplier has been named to this build. For each one, the list above (items 1 to 8) is what
is missing.
