# Synthetic supplier

A **synthetic** subscription supplier for tests and demo mode. No AI model and no real provider
is behind it. Loopback only. It is not an integration with anyone and verifies nothing about a
real supplier. Protocol: `docs/planning/phase2/S04-contracts.md` section 6.

## Run

```
node tests/fixtures/synthetic-supplier/src/cli.ts --port 4500
```

The control token is `SYNTHETIC_SUPPLIER_CONTROL_TOKEN` (default
`synthetic-control-local-only`). The CLI refuses a non-loopback `--host` and `MUXAI_MODE=live`.
All state is in memory: a restart forgets accounts and counters.

In a test:

```ts
import {
  startSyntheticSupplier,
  syntheticControl,
} from '<relative>/tests/fixtures/synthetic-supplier/src/index.ts';

const supplier = await startSyntheticSupplier({ port: 0, controlToken: 'a-token-of-16-chars+' });
const control = syntheticControl(supplier.url, 'a-token-of-16-chars+');
const [account] = await control.accounts({ accounts: [{ id: 'a1' }] });
// account.apiKey is the credential; `${supplier.url}/v1` is the adapter base URL.
await supplier.close();
```

Every response carries `x-muxai-synthetic: true`.

## Supplier API (`Authorization: Bearer syn_<accountId>_<secret>`)

| Route                       | Notes                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /v1/chat/completions` | `model` starts with `synthetic-`; `stream`, `max_tokens` / `max_completion_tokens`                                                                                                               |
| `GET /v1/account`           | `{ object, synthetic, id, plan, expiresAt, state: active / expired / restricted, models, cost }`                                                                                                 |
| `GET /v1/account/usage`     | `{ object, synthetic, accountId, reportedAt, windows: [{ key, unit, allowance, consumed, resetsAt, shared, model? }] }`; `allowance` and `consumed` are decimal strings, `allowance` may be null |

Usage is in the body, and in the chunk that carries `finish_reason` when streaming.
Prompt tokens are `3 + sum(4 + ceil(chars / 4))` per message; one output token is four
characters of text. The same request gives the same text.

Errors are `{ error: { type, code, message } }`:

| Status | Code                                                               | Headers                                                                                                          |
| ------ | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| 401    | `invalid_api_key`                                                  |                                                                                                                  |
| 402    | `subscription_expired` (chat only; account and usage still answer) |                                                                                                                  |
| 403    | `policy_restricted`                                                |                                                                                                                  |
| 404    | `model_not_found`, `usage_report_unavailable`, `not_found`         |                                                                                                                  |
| 429    | `quota_exceeded`, `concurrency_limit_exceeded`                     | `x-quota-scope: account / group`, `x-quota-reset: <ISO>`, `retry-after`, `x-quota-key` (URL-encoded, quota only) |
| 5xx    | `temporarily_unavailable`                                          |                                                                                                                  |

## Control plane (`Authorization: Bearer <control token>`)

| Route                      | Body                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /__control/reset`    | removes everything, real clock                                                                                                                                                                                                                                                                                                                                                               |
| `POST /__control/accounts` | `{ groups?: [{ id, windows?, concurrency? }], accounts?: [{ id, secret?, plan?, expiresAt?, groupId?, windows?, concurrency?, models?, estimatedOnly?, usageReport?, hideAllowance?, responseTokens?, cost? }] }` returns `{ accounts: [{ id, apiKey, plan, expiresAt, groupId }] }`; registering an ID again replaces the definition and keeps the consumption of windows with the same key |
| `POST /__control/clock`    | `{ now, frozen? }` (frozen by default), `{ advanceSeconds }`, `{ advanceMs }`, `{ reset: true }`                                                                                                                                                                                                                                                                                             |
| `POST /__control/faults`   | `{ accountId?, latencyMs?: {min,max}, chunkDelayMs?, errorRate?, serverError?, rateLimit?: {scope?,resetSeconds?}, authFailure?, policyRestriction?, midStreamCut?: {afterTokens}, usageReportDelayMs?, usageReportOutage?, times? }`; replaces the fault set of the target; no fault fields clears it; an account's own set wins over the global one                                        |
| `POST /__control/expire`   | `{ accountId }`                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /__control/state`     | `{ now, accounts, groups, faults }`, each account and group with `accepted`, `rejectedQuota`, `rejectedConcurrency`, `inputTokens`, `outputTokens`, `inFlight`, `peakInFlight` and `windows: [{ key, unit, kind, allowance, consumed, peak, resetsAt, model }]`; no secrets                                                                                                                  |

A window is `{ key, unit, allowance, kind: FIXED / ROLLING, sizeSeconds, anchor?, model? }` with
unit `REQUESTS`, `TOKENS_TOTAL`, `TOKENS_INPUT` or `TOKENS_OUTPUT`. Window keys are unique
across an account and its group.

## Counting

A request is admitted only if every window (the account's and its group's) has room for one
request, the prompt and the output it is about to produce, so `peak` never exceeds `allowance`.
Output that is never sent (cut or abandoned stream) is given back. Refused and fault-injected
requests consume nothing.

## Contracted mode (prepaid bundles)

The same process also plays a **synthetic** seller of prepaid capacity, for the profile-driven
adapter (provider kind `contracted_supplier`). It is as synthetic as the rest: no seller's
product, no vendor's wire promise, channel `SYNTHETIC`, never in live mode. Its accounts, keys and
counters are separate from the subscription mode above.

### Profile facts

| Field             | Value                                                                           |
| ----------------- | ------------------------------------------------------------------------------- |
| Base address      | `<fixture URL>/contracted/v1` (plain http, loopback)                            |
| `auth`            | `AUTHORIZATION_BEARER`: `Authorization: Bearer synk_<accountId>_<secret>`       |
| `dialect`         | `openai_chat_completions`                                                       |
| `chatPath`        | `/chat/completions`                                                             |
| Model ids         | any id that starts with `synthetic-` (the profile uses `synthetic-bundle-chat`) |
| Usage parser      | `openai_usage`, in the answer and in the final stream chunk                     |
| Error parser      | `openai_error`                                                                  |
| Identity endpoint | `GET /account`, parser `synthetic_account_v1`, free                             |
| Quota endpoint    | `GET /account/usage`, parser `synthetic_quota_v1`, free                         |
| Balance endpoint  | `GET /user/balance`, parser `deepseek_user_balance` (that shape), free          |
| Charge units      | `TOKENS_TOTAL`, `TOKENS_INPUT`, `TOKENS_OUTPUT`, `REQUESTS`                     |
| Reset             | `NEVER`: a bundle depletes and stays depleted                                   |
| Keys              | several keys of one account draw on the same bundle                             |

The three GET calls consume nothing.

### Answers

`POST /chat/completions` reads `model`, `messages`, `stream`, `max_tokens` /
`max_completion_tokens`; other fields (`stream_options`, ...) are ignored. Token counting is that
of the subscription mode.

- Without streaming: `{ id, object: "chat.completion", created, model, synthetic: true,
choices: [{ index: 0, message: { role: "assistant", content }, finish_reason }],
usage: { prompt_tokens, completion_tokens, total_tokens } }`.
- With streaming (`text/event-stream`): a chunk with `delta.role`, one `delta.content` chunk per
  token, then one chunk with `delta: {}`, `finish_reason` and `usage`, then `data: [DONE]`.
- `finish_reason` is `stop`, or `length` when `max_tokens` cut the answer.
- `GET /account`: `{ object: "account", synthetic, id, plan, expiresAt, state: "active" |
"expired" | "restricted", models, cost: null }`.
- `GET /account/usage`: `{ object: "account.usage", synthetic, accountId, reportedAt, windows }`
  with the window `bundle` (`shared: false`) and, in a group, `group-bundle` (`shared: true`):
  `{ key, unit, allowance, consumed, resetsAt: null, shared }`, amounts as decimal strings.
  `consumed` never exceeds `allowance`; overflow is not part of the report.
- `GET /user/balance`: `{ is_available, balance_infos: [{ currency, total_balance,
granted_balance, topped_up_balance }] }`, amounts as decimal strings. A balance is set per
  account, is not a quota and does not move with use.

### Errors

Body `{ error: { type, code, message } }`; the message starts with `[synthetic supplier]`.

| Status | Code                                                           | When                                                     | Headers                                                         |
| ------ | -------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------- |
| 400    | `invalid_request`                                              | unreadable request                                       |                                                                 |
| 401    | `invalid_api_key`                                              | unknown key, `invalidKey`, and a key of another region   |                                                                 |
| 402    | `subscription_expired`                                         | chat after the term ended (the GET calls still answer)   |                                                                 |
| 402    | `bundle_exhausted`                                             | the account's bundle has no room and overflow is off     | `x-quota-scope: account`, `x-quota-key: bundle`                 |
| 429    | `shared_quota_exhausted`                                       | the group cap has no room (a hard stop, overflow or not) | `x-quota-scope: group`, `x-quota-key: group-bundle`             |
| 429    | `rate_limit_exceeded`                                          | `rateLimit` switch                                       | `retry-after`, `x-quota-scope: account`, `x-quota-reset: <ISO>` |
| 403    | `policy_restricted`                                            | chat and usage under `policyRestriction`                 |                                                                 |
| 404    | `model_not_found`                                              | a model the account does not offer                       |                                                                 |
| 404    | `usage_report_unavailable`, `balance_unavailable`, `not_found` | report or balance switched off, unknown route            |                                                                 |
| 503    | `temporarily_unavailable`                                      | `serverError` switch (status as set, default 503)        |                                                                 |

A depleted bundle and a used-up group cap send no `retry-after` and no reset time: there is none.

### Counting

A request is admitted only if the group cap has room for the prompt and the output it is about
to produce, and, with overflow off, the account's bundle too (so `used` never exceeds `amount`
and a request that fits exactly empties it). With overflow on, the part beyond the bundle is
counted as `overflow.units` at `pricePerUnitNanoUsd` each. Output that is never sent is given
back, overflow first. Refused requests consume nothing. A request answered with a malformed body
or never answered (`timeout`) **was served and is consumed in full**: the caller cannot know.

### Control routes (control token)

| Route                                 | Body                                                                                                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /__control/contracted/accounts` | `{ groups?: [{ id, cap: { unit, amount } }], accounts?: [Account] }` returns `{ accounts: [{ id, apiKey, apiKeys, groupId, expiresAt }] }`                                                                           |
| `POST /__control/contracted/faults`   | `{ accountId?, invalidKey?, regionMismatch?, policyRestriction?, rateLimit?: { resetSeconds? }, sharedQuotaExhausted?, serverError?, malformedBody?, timeout?, streamCut?: { afterTokens }, chunkDelayMs?, times? }` |
| `POST /__control/contracted/expire`   | `{ accountId }`                                                                                                                                                                                                      |
| `GET /__control/contracted/state`     | the witness, below                                                                                                                                                                                                   |

`Account` is `{ id, bundle: { unit, amount }, overflow?: { enabled, pricePerUnitNanoUsd }, groupId?,
keys?, secrets?, plan?, expiresAt?, models?, responseTokens?, balance?: [{ currency, total,
granted, toppedUp }] | null, balanceAvailable?, usageReport? }`. `keys` is the number of keys
(1 to 5, default 1). Registering an id again replaces the definition and keeps its keys and
counters. `POST /__control/reset` and `/__control/clock` act on both modes.

A fault set replaces the target's earlier one; with no switch it is cleared; an account's own set
wins over the global one. `times` limits how many requests it hits. `invalidKey`,
`regionMismatch`, `rateLimit`, `serverError`, `malformedBody` and `timeout` apply to every
supplier route; `sharedQuotaExhausted` and `streamCut` to chat only. Under `policyRestriction`
`GET /account` answers 200 with `state: "restricted"`, chat and usage answer 403
`policy_restricted`, the balance still answers, and nothing is consumed.

`GET /__control/contracted/state`:

```
{ synthetic: true, now, unknownKeyRefusals,
  accounts: [{ id, groupId, expiresAt, keys, acceptedByKey: [..],
               bundle: { unit, amount, used },
               overflow: { enabled, pricePerUnitNanoUsd, units, costNanoUsd },
               accepted, inFlight, peakInFlight,
               refusals: { invalidKey, expired, bundleExhausted, sharedQuota, rateLimit } }],
  groups:   [{ id, cap: { unit, amount, used }, accepted, refused }],
  faults: [..] }
```

The same function is `syntheticControl(url, token).contracted` (`accounts`, `faults`, `expire`,
`state`), with the types in `src/types.ts`.
