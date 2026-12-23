# Money in MuxAI

How credit, charges and subscriptions work, for customers and operators.

## Currency

Balances, prices and charges are in US dollars, kept as whole nano-dollars (0.000000001 USD), so
no rounding drift can occur. Payments are made in TOMAN (not IRR; 1 TOMAN is 10 IRR). The operator
sets the rate (default 300,000 TOMAN per USD). Each payment keeps the rate it was made at; a later
rate change does not alter it.

## Topping up

1. A workspace admin requests a top-up in TOMAN and receives a pro forma invoice showing the amount,
   the tax line, the total to transfer, the rate and the credit in USD. Tax does not become credit.
2. After the bank transfer the admin submits the bank reference, optionally with a proof file.
3. The operator approves or rejects. Approval adds the credit once, even if clicked twice. A bank
   reference can be used once per payer.

## What a request costs

Before a request runs, the most it could cost is **held** from the balance. If the balance or a
spending cap does not cover that amount, the request is refused and nothing is charged. When the
request finishes, the actual usage is charged and the rest of the hold is returned.

- A request that fails before reaching a provider costs nothing.
- If a stream is interrupted after content arrived, the usage known so far is charged and marked
  as estimated.
- If a provider times out, the hold stays until the outcome is settled by the system or by the
  operator. It is never assumed to be free.
- The hold also stays when an answer arrives without a usable token count, or when a request never
  reports how it ended. Held requests are listed for the workspace with their amount and reason, and
  a usage entry says when an operator reviewed its charge.
- If real usage exceeds the held maximum, the excess is taken from the available balance if there
  is any; the balance never goes below zero.
- The price in force when the request was accepted applies, even if prices change meanwhile.

The customer price is the negotiated workspace price if there is one, otherwise the reseller price
list, otherwise the public price, then any volume discount (by calendar month in UTC, wallet usage
only).

## Spending caps and alerts

Admins can cap a workspace, a member or an API key. A cap limits spending; it does not move money
into a separate pot. Alerts are raised at 70 %, 90 % and 100 %, once per funding cycle or budget
period. The holder of a subscription seat is told the same way when 70, 90 or 100 % of the seat's
allowance is used, once per threshold and period; administrators are not notified per seat. The
thresholds are fixed. A budget can be exceeded only when a provider reports more usage than the held maximum, and
only by requests already accepted.

## Credit kinds and expiry

Credit is paid, trial or promotional. The credit that expires first is used first. Expired credit
cannot be used. Only paid credit can be transferred by a reseller.

## Subscriptions

A plan has a monthly or yearly price, a number of seats and an included allowance per seat and
month. Studio use by a seated member is taken from that allowance and never from the wallet. When
it is used up, requests are refused until the reset date shown. API keys do not use the allowance.
A plan may also include a grant of API credit.

A plan lists the Studio features it includes, from a fixed set: assistants, knowledge base, image,
audio and video. Chat, playground and model comparison are in every plan. The server enforces this: a
request for a feature the plan lacks is refused (403 `TOOL_NOT_IN_PLAN`). Listing, downloading and
deleting your own data never needs a seat or the feature.

A running subscription keeps the plan version it was sold on. A change to the plan applies from the
renewed term. The demo data has a full "Team" plan and a "Starter" plan without any of these features
(on sale, held by nobody).

## Resellers

A reseller transfers paid credit to its own customers. Only the operator can reverse a transfer. A
reseller sees its customers' balances and totals, never their prompts or API keys.

## Corrections

Recorded transactions are never edited or deleted. A mistake is fixed by a new transaction that
reverses it (a refund, reversal or adjustment), so the history stays complete.
