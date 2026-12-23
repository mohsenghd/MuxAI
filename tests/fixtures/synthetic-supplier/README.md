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
