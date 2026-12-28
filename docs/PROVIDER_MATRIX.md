# Provider matrix

State of 2026-12-24. Sources: the profile registry
(`packages/gateway/src/supply/profiles/`) and the provider matrix
(`packages/gateway/src/provider-matrix.ts`). Facts about a seller were read on its public pages on
the dates shown; nothing is taken from memory.

**Nothing has been verified live.** No seller's API was called, no account was created and no real
credential was used. **The owner reports agreements with independent suppliers to distribute
subscription capacity through MuxAI keys; none has been entered into this installation as an
agreement record, and no seller's technical specification (address, authentication, models, usage
report, reset, overage rule) has been given to the build.** The independent-seller preset
`contracted-chat-v1@1` requires those facts from the operator before any pilot.
The "Contract" column says "None entered" for that reason. A generic OpenAI-compatible
adapter does not verify an individual seller's subscription: it shows that MuxAI speaks a protocol,
not that a seller's product, quota or billing behaves as recorded here.

Three statuses are kept apart everywhere:

| Status | Meaning |
|---|---|
| Direct official API | The seller's own documented, pay-as-you-go or bundle API |
| Negotiated capacity | Capacity bought under a contract, with the access method the contract documents |
| Synthetic | A local test fixture of this repository; never in live mode |

Two ways into the platform (D-P3-1): **metered** use is a provider kind under Providers;
**capacity under an agreement** is a supplier profile and a connection under Admin > Supply. The
Providers path does not check an agreement: whoever switches such a provider on is responsible for
having the right to use it for customers.

In the "tested" column, "gateway suite" is `pnpm --filter @muxai/gateway test`, against mocks and
samples written from the sellers' documentation. "Bundle slice" is
`apps/api/test/supply/routing/contracted.test.ts`: connection, account, non-renewing bundle and the
hybrid case through the application's routes, **on the synthetic fixture**; hybrid cost with the
capacity engine that the application runs is in
`apps/api/test/supply/economics/engine-overflow.test.ts`. The wire-contract tests of the four
families are `packages/gateway/test/supply/{glm,deepseek,qwen,kimi}/`; refused plan addresses are in
`plan-addresses.test.ts`; capacity, late stops and one-seller-account attacks are in
`apps/api/test/supply/{capacity,adversarial}/`. None of them proves anything about a seller.

## Capabilities by family

"Code" means implemented and tested against mocks or the local fixture. Nothing in any column is
verified live.

| Family | Direct official API | Negotiated capacity | Synthetic |
|---|---|---|---|
| GLM (Z.ai) | Code: kind `zai`, profile `zai-api-bundle` | Compatible independent seller via `contracted-chat-v1` | Contracted fixture |
| DeepSeek | Code: kind `deepseek`, profile `deepseek-api` | Compatible independent seller via `contracted-chat-v1` | Contracted fixture |
| Qwen (Alibaba Cloud) | Code: kind `qwen`, profile `alibaba-model-studio-api` | Compatible independent seller via `contracted-chat-v1` | Contracted fixture |
| Kimi (Moonshot AI) | Code: kind `moonshot`, profile `moonshot-api` | Compatible independent seller via `contracted-chat-v1` | Contracted fixture |

The fixture is one synthetic product; it stands for the contracted path, not for any family's
behaviour.

## 1. Direct official API

| Seller and product | Commercial backend | Code implemented | Tested locally | Verified live | Usage source | Beyond the prepaid amount | Contract | Missing |
|---|---|---|---|---|---|---|---|---|
| Z.ai, GLM general API (metered; kind `zai`) | The operator's responsibility; see the Z.ai bundle row for the terms | Kind, error rules and registration as a Providers kind | Gateway suite: `glm/glm.test.ts`, `presets.test.ts`, mock | | In the answer and the last stream chunk; no usage or balance call | Pay as you go from the account; bundles of the account are used first, whatever asks | None entered | Free health check (none documented); JSON schema output |
| Z.ai, API usage bundle (profile `zai-api-bundle`; modes BUNDLE, HYBRID) | Only with a written agreement or consent of Z.ai (use inside an application is allowed; sub-licensing only with written consent) | Profile, error rules, contracted adapter and connections API: yes | Gateway suite: `glm/glm.test.ts`, mock. The bundle slice ran on the synthetic fixture, not on this profile's seller | | In the answer and the stream; **no balance, usage or bundle call and no free check: "Verification pending"** | **Automatic metered: the bundle is consumed first, then calls are billed pay as you go; no documented way to switch that off. Bundle-only is never safe from the seller's side: it needs an operator's confirmation that a stop setting is on, or a fresh one of zero cash balance, no automatic recharge and no credit line (see below)**. Hybrid: where the split at the end of the bundle cannot be known it is `UNKNOWN`, held against the cap until an operator states the cost; without a metered rate on file a hybrid account serves nothing (D-P3-18) | None entered | **Unit, amount, validity and eligible models are not documented publicly: they come from the order.** Reset rule. Z.ai's plan codes (1308 to 1311, 1314, 1316 to 1321) conclude nothing about a bundle or a term |
| DeepSeek, API (profile `deepseek-api`; kind `deepseek`) | Capacity: only with a written agreement that covers resale (the platform terms could not be opened) | Metered kind, profile, balance parser and balance read in the product: yes | Gateway suite: balance, usage and profile samples; metered path against a mock | | In the answer and the stream; balance call (**a balance is not a quota**) | Hard stop: refused when the balance is empty (402). No documented switch needed or offered | None entered | No quota report, identity call or reset rule. No page calls the balance call free (treated as free: not on the price list). That keys share one balance is assumed |
| Alibaba Cloud, Model Studio API (profile `alibaba-model-studio-api`; kind `qwen`) | Capacity: only with a written agreement (the product terms were not read) | Metered kind: yes. Profile and region diagnosis: yes | Gateway suite: regions, refused plan keys, profile; metered path against a mock | | In the answer and the stream; none else | Not documented: treated as automatic metered, so bundle-only would need the same confirmations. No documented switch | None entered | No free connection check, balance, quota report, identity call or reset rule. **Keys are bound to regions.** Model availability per region not documented |
| Moonshot AI, Kimi Platform API (profile `moonshot-api`; kind `moonshot`) | Only with a written authorization (terms 3.2(6) and 3.4(9): no sub-licensing, no transfer of keys) | Metered kind, profile, balance parser and balance read in the product: yes | Gateway suite: balance, refused Kimi Code key, profile; `metered-vendors.test.ts`, mock | | In the answer and the stream; balance call (**a balance is not a quota**) | Hard stop when the balance is empty. No documented switch needed or offered | None entered | No quota report, identity call or reset rule. Balance call free by inference only. The mainland China platform is not offered (currency of its balance not confirmed) |

**Automatic overage and bundle-only use (D-P3-6).** Where the behaviour is automatic
metered or undocumented, only the seller can stop the charges. A bundle-only connection then needs
an operator's dated confirmation (seller's stop setting on, or zero cash balance with no automatic
recharge, no credit line and no use outside MuxAI; expires after 24 hours by default, 7 days at
most). A positive balance needs the separate overflow authorization and a cap. On every profile
whose keys share one allowance, routing also needs the seller account reference
(`REFERENCE_MISSING`). Where a seller documents no free check, an operator can put the account in
service only by attestation (D-P3-16): it stays "Verification pending" and is never shown as
verified. The public Z.ai API usage bundle cannot be
activated bundle-only without such a confirmation. Details:
[SUPPLIER_INTEGRATION.md](SUPPLIER_INTEGRATION.md#bundles-and-use-beyond-them).

## 2. Negotiated capacity

| Seller and product | Commercial backend | Code implemented | Tested locally | Verified live | Usage source | Beyond the prepaid amount | Contract | Missing |
|---|---|---|---|---|---|---|---|---|
| Independent seller, `contracted-chat-v1@1` | Requires approved agreement and exact origin | Bearer key, OpenAI chat and streaming, explicit model mapping | Profile checks and connection creation, including refusals | No | Response or final stream chunk. No balance or quota endpoint | Unknown. Require evidence of a stop or control hybrid exposure with caps and rates | None entered | [Seller specification and pilot](SUPPLIER_INTEGRATION.md) |

## 3. Interactive-only products: never routed

These are profiles so that the console can say why they cannot be connected. Their terms limit them
to a person's own interactive use or to listed coding tools; no agreement record changes that. A
separate negotiated product of the same vendor would be another profile.

| Seller and product | Why not | Code implemented | Tested locally | Verified live | Usage source | Beyond the prepaid amount | Contract | Missing |
|---|---|---|---|---|---|---|---|---|
| Z.ai, GLM Coding Plan (`zai-coding-plan`) | Supported coding tools only; no sharing, no resale | Profile; never called | Gateway suite: `profiles.test.ts` | | None | Not documented | None entered | Models, charge units, connection check, balance, quota report, identity. Quota per 5 hours and per week; time zone not documented |
| Alibaba Cloud, Model Studio Token Plan (`alibaba-token-plan`) | Interactive use only | Profile; refusal of its `sk-sp-` keys | Gateway suite | | None | Hard stop when Credits are used up | None entered | Connection check, balance, quota report, identity; time zone of the monthly reset |
| Alibaba Cloud, Model Studio Coding Plan (`alibaba-coding-plan`) | Coding tools only | Profile; refusal of its `sk-sp-` keys | Gateway suite | | None | Not documented | None entered | Connection check, balance, quota report, identity; time zone of the limits |
| Moonshot AI, Kimi Code (`kimi-code`) | Personal interactive use only; no resale, no automation | Profile; refusal of its `sk-kimi-` keys | Gateway suite | | None | Not documented | None entered | Models, charge units, connection check, balance, quota report, identity, reset rule |

The contracted adapter refuses an interactive product and its documented key prefixes before any
call (gateway suite, `contracted.test.ts`).

## 4. Synthetic (test fixtures, no seller and no model)

| Fixture | Code implemented | Tested locally | Usage source | Beyond the prepaid amount |
|---|---|---|---|---|
| Subscription supplier (kind `synthetic_subscription`, Phase 2) | Yes | Phase 2 suites and browser journeys ([SUPPLY_QA_REPORT.md](SUPPLY_QA_REPORT.md)) | Answer and quota report | Windows that reset; refused when used up |
| Contracted mode: prepaid bundle and group cap (`tests/fixtures/synthetic-supplier`; profile `synthetic-contracted-bundle`) | Yes: fixture, profile and adapter | Tests of the fixture; gateway suite `contracted.test.ts` (adapter against it); bundle slice; connection journeys in the browser | Answer, stream, quota report, balance | Hard stop, or counted overflow when switched on for an account. The profile states automatic metered, the case that needs protection. Where the split cannot be known it is `UNKNOWN`; without a metered rate a hybrid account serves nothing |

## 5. Other provider kinds (metered, Providers section)

OpenAI, Anthropic, Google Gemini, xAI, Mistral, OpenRouter, OpenAI-compatible servers, Azure
OpenAI, Amazon Bedrock and Google Vertex AI have adapters from Phase 1, implemented from
documentation and tested against local mocks only; none was verified live. Their sources, dates
(2026-12-23) and limits are in `packages/gateway/src/provider-matrix.ts`.

## Refusals and limits

The refusal codes, their remedies and the known limits (reference comparison, plan hosts that are
not in the registry, and others) are in
[SUPPLIER_INTEGRATION.md](SUPPLIER_INTEGRATION.md#refusals-an-operator-can-meet).

## Sources

Read on 2026-12-24.

### Z.ai (`zai-api-bundle`, and the general API of kind `zai`)

- https://docs.z.ai/api-reference/introduction (base address, key, bundle first and then pay as you go)
- https://docs.z.ai/api-reference/llm/chat-completion
- https://docs.z.ai/api-reference/api-code
- https://docs.z.ai/guides/capabilities/streaming
- https://docs.z.ai/guides/capabilities/cache
- https://docs.z.ai/devpack/notice/api-key-management

### Z.ai (`zai-coding-plan`)

- https://docs.z.ai/devpack/usage-policy
- https://docs.z.ai/devpack/faq
- https://docs.z.ai/devpack/tool/others

### DeepSeek (`deepseek-api`)

- https://api-docs.deepseek.com/
- https://api-docs.deepseek.com/api/get-user-balance/
- https://api-docs.deepseek.com/quick_start/pricing/
- https://api-docs.deepseek.com/api/create-chat-completion
- https://api-docs.deepseek.com/quick_start/error_codes

### Alibaba Cloud (`alibaba-model-studio-api`)

- https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope
- https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
- https://www.alibabacloud.com/help/en/model-studio/error-code
- https://www.alibabacloud.com/help/en/model-studio/models
- https://www.alibabacloud.com/help/en/model-studio/token-plan-permissions-and-usage (key prefix)

The provider matrix entry of kind `qwen` (read 2026-12-23):
https://help.aliyun.com/en/model-studio/compatibility-of-openai-with-dashscope

### Alibaba Cloud (`alibaba-token-plan`)

- https://www.alibabacloud.com/help/en/model-studio/token-plan-permissions-and-usage
- https://www.alibabacloud.com/help/en/model-studio/token-plan-usage-quota
- https://www.alibabacloud.com/help/en/model-studio/more-tools
- https://help.aliyun.com/en/model-studio/cherry-studio

### Alibaba Cloud (`alibaba-coding-plan`)

- https://www.alibabacloud.com/help/en/model-studio/coding-plan

### Moonshot AI (`moonshot-api`)

- https://platform.kimi.ai/docs/pricing/chat.md
- https://platform.kimi.ai/docs/api/balance
- https://platform.kimi.ai/docs/api/chat.md
- https://platform.kimi.ai/docs/api/errors.md
- https://platform.kimi.ai/docs/api/models-overview.md
- https://platform.kimi.ai/docs/agreement/modeluse.md

### Moonshot AI (`kimi-code`)

- https://www.kimi.com/en/help/kimi-code/community-guidelines
- https://www.kimi.com/code/docs/en/
- https://www.kimi.com/code/docs/en/third-party-tools/hermes.html
