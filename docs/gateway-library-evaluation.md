# Gateway library evaluation

Question (SPEC §4): should MuxAI build on LiteLLM or a similar gateway library instead of its own gateway?

**Decision: no library is embedded.** This was a desk evaluation: documentation and repository pages were read on
2026-12-23. Nothing was installed or tried. The decision was taken in planning, before these pages were read;
this check did not overturn it.

## Criteria

1. **Billing control.** Reserve the maximum cost before the supplier is called, settle exactly once, amounts as
   integers, usage split into non-overlapping categories, cost recorded for each attempt and route.
2. **Failover.** Another supplier of the same model only, and only before the first content. No replay, no other model.
3. **Runtime.** The product is one Node.js/TypeScript codebase (API process and worker) that must run on a
   Windows machine without system-wide installs.
4. **Licence** that allows commercial use.

## What was considered

| | LiteLLM as a library | LiteLLM as a proxy | Portkey Gateway | Vercel AI SDK |
|---|---|---|---|---|
| Licence | MIT, except the `enterprise/` directory [1] | same | MIT [7] | Apache 2.0 [10] |
| Runtime | Python 3.10 or newer [2] | a separate Python service; PostgreSQL for keys and spend, Redis for several instances [3][4] | a separate service; can run on Node.js [7] | TypeScript packages used in the application [8] |
| Usage | OpenAI-style usage object for all providers; access to the provider's own fields not found on the page [5] | same | not checked in detail | cache reads, cache writes and reasoning separately, plus the provider's raw object [9] |
| Budget hold | not checked | yes, on by default, but "without making the cap a hard ceiling" [6] | not mentioned on the page read | not checked |
| Failover | retries and fallbacks in its `Router` [2] | to another model group, before the first chunk; the page warns against restarting after partial output [11] | to another provider or model [7] | retries, 2 by default, can be switched off [9] |

- **LiteLLM as a library** cannot be called from Node.js directly: it would need a Python process anyway.
- **LiteLLM as a proxy** covers far more providers than we do and has its own keys, budgets and spend records. That
  is the problem: there would be two sources of truth for money. Its hold does not replace ours: it is not a hard
  limit and does not cover every scope [6], while our wallets must never go negative. Prices are decimal dollars
  per token [12] and spend is written to its database in intervals [4]; our ledger uses integers and settles
  before the end of the answer. We would still need our own reservation and settlement around it, and would have to
  switch off its retries and fallbacks or read every attempt back from it.
- **Portkey Gateway** (only its repository page was read) is also a separate service with its own retries and fallbacks.
- **Vercel AI SDK** is the closest fit: same language, in process, raw usage available. It would replace only the
  adapters, not routing, attempt records, limits or billing. Not compared in depth: how it reports a cut stream,
  a timeout or whether the supplier was reached, which decide what a customer is charged.

## What the decision costs

- We maintain our own adapters: one shared transport for OpenAI-compatible suppliers, and separate ones for
  Anthropic, Gemini, Bedrock and Vertex AI. Every change at a supplier is our work.
- **No adapter has been run against a real supplier.** They were written from documentation and tested against a
  local mock. A widely used library has met real traffic; ours has not.

## When to look again

- The first runs with real credentials show repeated errors in our adapters, or upkeep takes too much time. Try the
  Vercel AI SDK behind the existing `ProviderAdapter` interface first: routing and billing would not change.
- Many more suppliers are needed. LiteLLM could then be connected as one more OpenAI-compatible supplier, with its
  retries and fallbacks off, and with a check that its usage figures agree with the supplier's invoice.

## Pages read

[1] [LiteLLM licence](https://raw.githubusercontent.com/BerriAI/litellm/main/LICENSE) · [2] [LiteLLM repository](https://github.com/BerriAI/litellm), [pyproject.toml](https://raw.githubusercontent.com/BerriAI/litellm/main/pyproject.toml) (version 1.116.0) ·
[3] [Virtual keys](https://docs.litellm.ai/docs/proxy/virtual_keys) · [4] [Production](https://docs.litellm.ai/docs/proxy/prod) ·
[5] [Usage](https://docs.litellm.ai/docs/completion/usage) ·
[6] [Budgets](https://docs.litellm.ai/docs/proxy/budgets), [settings](https://docs.litellm.ai/docs/proxy/config_settings) (first part) ·
[7] [Portkey Gateway repository](https://github.com/Portkey-AI/gateway) · [8] [AI SDK provider management](https://ai-sdk.dev/docs/ai-sdk-core/provider-management) ·
[9] [AI SDK streamText](https://ai-sdk.dev/docs/reference/ai-sdk-core/stream-text) · [10] [AI SDK licence](https://raw.githubusercontent.com/vercel/ai/main/LICENSE) ·
[11] [Reliability](https://docs.litellm.ai/docs/proxy/reliability) · [12] [Custom pricing](https://docs.litellm.ai/docs/proxy/custom_pricing)
