# Live smoke check

A hand-run check that a seller's API answers a synthetic prompt **through MuxAI's own gateway
adapter** (live mode), so a pass says something about the product's path. **It can spend money**, so
it is off by default and part of nothing: not `start.ps1`, not `verify.ps1`, not the tests, not CI. No
configuration check of the product triggers it. It has not been run against any seller.

```
pnpm smoke:live
```

With the committed configuration it refuses (exit code 2) and calls nothing.

## What is called

The adapter of the configured profile (newest version), with its address, authentication, request
parameters, usage reading and error rules; never a fixture and never demo mode. `adapterPath`
chooses between the product's two paths: `connection` (default, the supply connection's adapter) or
`provider` (the provider registered under Providers; only the metered `zai` and `moonshot` kinds
have one of their own).

On the connection path, a profile that documents a free connection check or balance read has it
called once first. If it does not pass, no chat request is sent. A chat request is never used as
the check.

## What must all hold

1. `MUXAI_LIVE_SMOKE_AUTHORIZATION` is exactly `<profileId>:<today in UTC, YYYY-MM-DD>`.
2. `smoke.config.json` names a profile of the registry that is neither `SYNTHETIC` nor
   `INTERACTIVE_ONLY`; a product sold only under an agreement also needs `agreementReference`.
3. The profile publishes the region's https address (a negotiated connection whose address is on
   an agreement record cannot be checked with this command), and the model is one of the profile.
   `hostLabel` is given exactly when the address has a `{name}` part, and the credential is not a
   key of a plan for interactive use.
4. `budgetNanoUsd` is above zero and at most 1 USD, both prices are above zero, `requests` is 1 to
   5 (chat requests), `retries` 0 or 1, `maxOutputTokens` 1 to 256.
5. `MUXAI_LIVE_SMOKE_API_KEY` holds the credential, and `CI` is not set.

Set both variables in the shell of that one run; do not put them in a file.

## The budget

One budget covers every request and retry of a run. Before an attempt its worst case (prompt
bytes + 64 as input tokens, `maxOutputTokens` as output) is taken from the budget; if that would
pass the limit, the attempt is not sent. Only reported usage gives part of it back; an attempt
without an answer keeps the whole worst case. The run stops at an answer without readable usage
and at an answer that costs more than its worst case. Only a server error or silence is retried;
a refusal is not. Cached and cache-write tokens are counted at the full input price.

It is computed from the prices written in the configuration: the seller's own invoice is the
authority, and wrong prices give a wrong bound. The budget does not carry over to the next run.

Output is status codes, token counts and the counted spend. No body, header or credential is
printed.

Tests of every refusal and of the budget, through the real adapter with a faked connection and DNS
lookup: `apps/api/test/ops/live-smoke.test.ts`.
