# Customer API reference

What the API accepts, ignores and refuses, and how it differs from the APIs it is modelled on.
Runnable scripts: [api-examples/README.md](api-examples/README.md).

Every request and response below was run against a local stack in demo mode (on another port). **All answers come from
the demo provider: no AI model was called.** Output is trimmed (`...`), IDs and timestamps vary.
`[[demo:...]]` in a prompt is an instruction to the demo provider and means nothing to a real model.
Integrations with real suppliers are implemented but have not been run against one.

Contents: [Base URL and authentication](#1-base-url-and-authentication) ·
[Endpoints](#2-endpoints) · [Cross-cutting behaviour](#3-cross-cutting-behaviour) ·
[Compatibility gaps](#4-compatibility-gaps) · [Existing tools and SDKs](#5-existing-tools-and-sdks) ·
[What customers never see](#6-what-customers-never-see)

## 1. Base URL and authentication

The local API listens on `http://127.0.0.1:4000`. The examples use:

```bash
export MUXAI_API_URL=http://127.0.0.1:4000
export MUXAI_API_KEY='mux_<your key>'      # created under API Access, shown once
```

| Where the key goes | Accepted on | Usual client |
|---|---|---|
| `Authorization: Bearer mux_...` | every endpoint | OpenAI |
| `x-api-key: mux_...` | every endpoint | Anthropic |
| `x-goog-api-key: mux_...` | every endpoint | Gemini |
| `?key=mux_...` | `/v1beta/...` only | Gemini |

- Prefer a header to `?key=`. A URL ends up in shell and browser histories and in proxy logs. On `/v1`
  the query parameter is not read and the answer is 401.
- If several are sent, the first value that starts with `mux_` wins, in the order of the table.
- `anthropic-version` and `anthropic-beta` are neither required nor checked. Any value gives the same
  behaviour, and a beta header enables nothing. They are not named in the ignored-parameters header.
- A missing, wrong, revoked or expired key, and a key of a suspended workspace, all answer 401 with the
  same text.
- `/v1` and `/v1beta` send no CORS headers. Call them from a server, not from a web page.
- API requests are paid from the workspace credit, never from a subscription allowance.

## 2. Endpoints

| Method and path | Shape |
|---|---|
| `GET /v1/models`, `GET /v1/models/{id}` | OpenAI |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses, stateless |
| `POST /v1/messages` | Anthropic Messages |
| `POST /v1/embeddings` | OpenAI Embeddings |
| `GET /v1beta/models`, `GET /v1beta/models/{id}` | Gemini |
| `POST /v1beta/models/{id}:generateContent` | Gemini |
| `POST /v1beta/models/{id}:streamGenerateContent` | Gemini |
| `POST /v1/batches`, `GET /v1/batches`, `GET /v1/batches/{id}` | MuxAI's own |
| `POST /v1/batches/{id}/cancel`, `GET /v1/batches/{id}/results` | MuxAI's own |

There is nothing else. Every chat model works through all four chat shapes; the shape does not decide
who serves the request.

How fields are treated:

- **Supported**: validated and passed on. A wrong type or range is a 400 that names the field.
- **Ignored**: accepted without effect. Top-level fields (and those of `generationConfig`,
  `thinkingConfig`, `text`, `reasoning` and `output_config`) are named in the response header
  `x-muxai-ignored-parameters`, at most 32 per object. Unknown fields deeper in messages and tools, such
  as `image_url.detail` or `cache_control`, are dropped **without** being named.
- **Refused**: 400, because ignoring it would change what you receive.

Some supported fields may still be ignored, depending on the model: `temperature`, `top_p`, `seed`,
`frequency_penalty`, `presence_penalty`, `parallel_tool_calls` and `reasoning_effort` (and their names in
the other shapes). The header then names them in the OpenAI spelling. The demo models ignore the last
five.

```
$ curl -i $MUXAI_API_URL/v1/chat/completions -H "Authorization: Bearer $MUXAI_API_KEY" \
    -H 'content-type: application/json' \
    -d '{"model":"muxai-demo-small","max_tokens":5,"messages":[{"role":"user","content":"Hi [[demo:tokens=5]]"}],
         "user":"u1","store":true,"metadata":{},"logit_bias":{},"seed":1,"service_tier":"auto","foo":1}'
HTTP/1.1 200 OK
x-request-id: req_ItOQ56qMQErAlJayVfZe1lMs
x-muxai-ignored-parameters: user,store,metadata,logit_bias,service_tier,foo,seed
```

### 2.1 GET /v1/models

Lists the models this key may use: enabled, priced, allowed for the key, and usable on `/v1`. Models for
images, speech, transcription and video are not listed, because no endpoint here serves them. No
pagination. `/v1/models/{id}` returns one entry, or 404 `model_not_found`.

```
$ curl $MUXAI_API_URL/v1/models/muxai-demo-small -H "Authorization: Bearer $MUXAI_API_KEY"
{"id":"muxai-demo-small","object":"model","created":1797994088,"owned_by":"muxai",
 "muxai":{"display_name":"MuxAI Demo Small (local demo fixture)","kind":"chat","demo":true,
  "capabilities":{"streaming":true,"tools":true,"structured_output":true,"vision":false,"embeddings":false},
  "context_window":32000,"max_output_tokens":4096,
  "prices":{"currency":"USD",
   "per_million_tokens":{"input":"0.200000000","cached_input":"0.020000000","cache_write":"0.250000000","output":"0.800000000"},
   "per_unit":{}}}}
```

The list is `{"object":"list","data":[...]}` with the same objects. `owned_by` is always `muxai`. The key
`muxai` is an extension of the OpenAI format:

| Field | Meaning |
|---|---|
| `kind` | `chat` or `embedding` |
| `demo` | `true` for the local demo models, which answer without any AI model |
| `capabilities` | what a request may ask of the model; anything `false` is refused |
| `context_window`, `max_output_tokens` | in tokens; `null` when not known or not applicable |
| `prices` | what **your workspace** pays, after a negotiated price and volume discount, as decimal strings; the same numbers as on the models page of the web app |
| `prices.per_unit` | prices per `image`, `audio_second`, `video_second` or `request`; empty when there are none |

Whether a model takes a reasoning setting is not recorded, so it is not shown. A model that a restricted key
may not use is missing from the list, and asking for it by ID gives 404.

### 2.2 POST /v1/chat/completions

| | Fields |
|---|---|
| Supported | `model`, `messages`, `max_completion_tokens` or `max_tokens`, `temperature` (0-2), `top_p`, `stop` (string or up to 4), `stream`, `stream_options.include_usage`, `tools` (type `function`, up to 128), `tool_choice`, `parallel_tool_calls`, `response_format`, `seed`, `frequency_penalty`, `presence_penalty`, `reasoning_effort` |
| Accepted only with their default | `n: 1`, `logprobs: false`, `modalities: ["text"]` |
| Ignored | `user`, `store`, `metadata`, `logit_bias`, `service_tier`, `prediction` and every other unknown field |
| Refused, `invalid_request` | `n` other than 1, `logprobs: true`, `top_logprobs`, `audio`, other `modalities`, `functions`, `function_call`, `web_search_options`, `stream_options` without `stream`, different values in `max_tokens` and `max_completion_tokens`, tools of another type |
| Refused, `capability_unsupported` | content parts `input_audio` and `file` |

Roles: `system`, `developer` (treated as `system`), `user`, `assistant`, `tool`. The old `function` role is
refused.

```
$ curl $MUXAI_API_URL/v1/chat/completions -H "Authorization: Bearer $MUXAI_API_KEY" \
    -H 'content-type: application/json' \
    -d '{"model":"muxai-demo-small","max_tokens":50,
         "messages":[{"role":"user","content":"Say hello. [[demo:tokens=20]]"}]}'
{"id":"chatcmpl-YD4huU0zIRh9uTdJIcE0aCZh","object":"chat.completion","created":1797993150,"model":"muxai-demo-small",
 "choices":[{"index":0,"message":{"role":"assistant","content":"This is a demo response from the local MuxAI demo provider. No AI model was call","refusal":null},"logprobs":null,"finish_reason":"stop"}],
 "usage":{"prompt_tokens":15,"completion_tokens":20,"total_tokens":35,
          "prompt_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},
          "completion_tokens_details":{"reasoning_tokens":0}}}
```

`finish_reason`: `stop`, `length`, `tool_calls`, `content_filter`. `refusal` and `logprobs` are always
`null`.

Stream: `data:` frames, first the role, then content, then the finish reason, then usage if
`include_usage` was set (all earlier chunks then carry `"usage":null`), then `[DONE]`:

```
$ curl -N ... -d '{"model":"muxai-demo-small","max_tokens":8,"stream":true,"stream_options":{"include_usage":true},
                   "messages":[{"role":"user","content":"Say hello. [[demo:tokens=8]]"}]}'
data: {...,"choices":[{"index":0,"delta":{"role":"assistant","content":""},"logprobs":null,"finish_reason":null}],"usage":null}
data: {...,"choices":[{"index":0,"delta":{"content":"This is a demo response "},"logprobs":null,"finish_reason":null}],"usage":null}
data: {...,"choices":[{"index":0,"delta":{"content":"from the"},"logprobs":null,"finish_reason":null}],"usage":null}
data: {...,"choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}],"usage":null}
data: {...,"choices":[],"usage":{"prompt_tokens":14,"completion_tokens":8,"total_tokens":22,...}}
data: [DONE]
```

### 2.3 POST /v1/responses

Stateless: nothing is stored, a response cannot be fetched later, and every response says
`"store": false`. Send the whole conversation in `input`.

| | Fields |
|---|---|
| Supported | `model`, `input` (string or items), `instructions`, `max_output_tokens`, `temperature` (0-2), `top_p`, `tools` (type `function`, up to 128), `tool_choice`, `parallel_tool_calls`, `text.format`, `reasoning.effort`, `stream` |
| Input items | `message`, `function_call`, `function_call_output` (text only). `reasoning` items are accepted and dropped |
| Ignored | `store: true`, `include`, `metadata` (the response shows `{}`), `truncation`, `user`, `service_tier`, `stream_options`, `text.verbosity`, `reasoning.summary` and every other unknown field |
| Refused, `invalid_request` | `previous_response_id`, `conversation`, `prompt`, `background: true`, `max_tool_calls`, `top_logprobs` |
| Refused, `capability_unsupported` | every tool that is not `function`, `input_file`, `input_image` with a `file_id`, `item_reference` and other item types |

```
$ curl $MUXAI_API_URL/v1/responses -H "Authorization: Bearer $MUXAI_API_KEY" -H 'content-type: application/json' \
    -d '{"model":"muxai-demo-small","instructions":"Be brief.","input":"Say hello. [[demo:tokens=8]]","max_output_tokens":8}'
{"id":"resp_WFj2HSkoispG3msRjUKwl8-V","object":"response","created_at":1797993203,"status":"completed","error":null,
 "incomplete_details":null,"model":"muxai-demo-small",
 "output":[{"id":"msg_WFj2HSkoispG3msRjUKwl8-V","type":"message","status":"completed","role":"assistant",
            "content":[{"type":"output_text","text":"This is a demo response from the","annotations":[],"logprobs":[]}]}],
 "instructions":"Be brief.","max_output_tokens":8,...,"store":false,...,
 "usage":{"input_tokens":21,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},
          "output_tokens":8,"output_tokens_details":{"reasoning_tokens":0},"total_tokens":29}}
```

An answer cut by the token limit has `"status":"incomplete"` and
`"incomplete_details":{"reason":"max_output_tokens"}`.

Event order of a text stream, each with a `sequence_number`:

```
response.created
response.in_progress
response.output_item.added
response.content_part.added
response.output_text.delta        (repeated)
response.output_text.done
response.content_part.done
response.output_item.done
response.completed                (carries usage; response.incomplete when cut)
```

A function call sends `response.output_item.added`, `response.function_call_arguments.delta`,
`response.function_call_arguments.done` and `response.output_item.done` instead.

### 2.4 POST /v1/messages

| | Fields |
|---|---|
| Supported | `model`, `max_tokens` (required, at least 1), `messages`, `system` (string or text blocks), `tools` (custom, up to 128), `tool_choice` with `disable_parallel_tool_use`, `stop_sequences` (up to 16), `temperature` (0-1), `top_p`, `stream`, `output_config.effort`, `output_config.format` |
| Content blocks | user: `text`, `image` (base64 or URL), `document` (plain text only), `tool_result` (text only). assistant: `text`, `tool_use` |
| Accepted and dropped, not named | `cache_control` inside blocks and tools; `thinking` and `redacted_thinking` blocks in assistant turns |
| Ignored | `top_k`, `thinking`, `metadata`, `service_tier`, `mcp_servers`, `container`, top-level `cache_control` and every other unknown field |
| Refused | `max_tokens: 0`, server tools (web search, code execution and the like), `file` sources, PDF documents, images in tool results, role `system` inside `messages` |

```
$ curl $MUXAI_API_URL/v1/messages -H "x-api-key: $MUXAI_API_KEY" -H 'anthropic-version: 2023-06-01' \
    -H 'content-type: application/json' \
    -d '{"model":"muxai-demo-small","max_tokens":8,"system":"Be brief.",
         "messages":[{"role":"user","content":"Say hello. [[demo:tokens=8]]"}]}'
{"id":"msg_lB7k3aN7TcyedaEHYLpUBhMu","type":"message","role":"assistant","model":"muxai-demo-small",
 "content":[{"type":"text","text":"This is a demo response from the"}],
 "stop_reason":"end_turn","stop_sequence":null,
 "usage":{"input_tokens":21,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":8}}
```

`stop_reason`: `end_turn`, `max_tokens`, `tool_use`, `refusal`. A matched stop sequence is reported as
`end_turn` with `"stop_sequence": null`. `input_tokens` excludes cache reads and writes.

Event order of a stream:

```
message_start            (usage is all zeros here)
content_block_start
content_block_delta      (text_delta or input_json_delta, repeated)
content_block_stop
message_delta            (stop_reason and the real usage, input tokens included)
message_stop
```

No `ping` events are sent. Read usage from `message_delta`, not from `message_start`.

### 2.5 POST /v1/embeddings

| | Fields |
|---|---|
| Supported | `model`, `input` (a string or up to 2,048 strings), `encoding_format` (`float` or `base64`), `dimensions` (1-4,096; the model decides which work) |
| Ignored | `user` and every other unknown field |
| Refused | token arrays, empty strings, an input longer than the model's context window |

```
$ curl $MUXAI_API_URL/v1/embeddings -H "Authorization: Bearer $MUXAI_API_KEY" -H 'content-type: application/json' \
    -d '{"model":"muxai-demo-embed","input":"a","dimensions":64}'
{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0,0,0,...,0.2873478855663454,...]}],
 "model":"muxai-demo-embed","usage":{"prompt_tokens":1,"total_tokens":1}}
```

`base64` is little-endian float32. The OpenAI Node SDK asks for it by default and decodes it correctly
(checked).

### 2.6 Gemini: /v1beta/models

Only the `/v1beta` prefix is served. A client that defaults to `/v1` must be pinned to `v1beta` (section 5).

`GET /v1beta/models` and `GET /v1beta/models/{id}` list chat models with their token limits. Gemini's format
has no fields for tools, structured output or image input, so `description` names them. Prices are on
`/v1/models`. No pagination, no embedding models.

```
$ curl $MUXAI_API_URL/v1beta/models/muxai-demo-small -H "x-goog-api-key: $MUXAI_API_KEY"
{"name":"models/muxai-demo-small","displayName":"MuxAI Demo Small (local demo fixture)",
 "description":"Supports: streaming, function calling, structured output.",
 "inputTokenLimit":32000,"outputTokenLimit":4096,
 "supportedGenerationMethods":["generateContent","streamGenerateContent"]}
```

`POST /v1beta/models/{id}:generateContent` and `:streamGenerateContent`. Field names are accepted in
`camelCase` and `snake_case`.

| | Fields |
|---|---|
| Supported | `contents`, `systemInstruction`, `tools[].functionDeclarations`, `toolConfig.functionCallingConfig`; in `generationConfig`: `temperature` (0-2), `topP`, `maxOutputTokens`, `stopSequences` (up to 5), `seed`, `presencePenalty`, `frequencyPenalty`, `responseMimeType` (`text/plain`, `application/json`), `responseSchema`, `responseJsonSchema`, `thinkingConfig.thinkingLevel` |
| Parts | `text`, `inlineData` (images only), `functionCall`, `functionResponse`. Parts marked `thought` are dropped |
| Accepted only with their default | `candidateCount: 1`, `responseModalities: ["TEXT"]` |
| Ignored | `safetySettings`, `labels`, `topK`, `speechConfig`, `logprobs`, `responseLogprobs`, `thinkingConfig.thinkingBudget`, `thinkingConfig.includeThoughts` and every other unknown field |
| Refused | `cachedContent`, `googleSearch`, `codeExecution` and every other built-in tool, `fileData`, inline PDF, audio or video, more than one candidate, image or audio output, other MIME types, a list of several (but not all) `allowedFunctionNames` |

```
$ curl $MUXAI_API_URL/v1beta/models/muxai-demo-small:generateContent -H "x-goog-api-key: $MUXAI_API_KEY" \
    -H 'content-type: application/json' \
    -d '{"systemInstruction":{"parts":[{"text":"Be brief."}]},"generationConfig":{"maxOutputTokens":8},
         "contents":[{"role":"user","parts":[{"text":"Say hello. [[demo:tokens=8]]"}]}]}'
{"candidates":[{"content":{"parts":[{"text":"This is a demo response from the"}],"role":"model"},"finishReason":"STOP","index":0}],
 "usageMetadata":{"promptTokenCount":21,"cachedContentTokenCount":0,"candidatesTokenCount":8,"thoughtsTokenCount":0,"totalTokenCount":29},
 "modelVersion":"muxai-demo-small","responseId":"t87YnlYO6l-CFT_rdA57VMoF"}
```

`finishReason`: `STOP`, `MAX_TOKENS`, `SAFETY`.

With `?alt=sse`, `streamGenerateContent` sends `data:` frames; only the last one has `finishReason` and
`usageMetadata`, and there is no end marker:

```
data: {"candidates":[{"content":{"parts":[{"text":"This is a demo response "}],"role":"model"},"index":0}],...}
data: {"candidates":[{"content":{"parts":[{"text":"from the"}],"role":"model"},"index":0}],...}
data: {"candidates":[{"content":{"parts":[],"role":"model"},"finishReason":"STOP","index":0}],"usageMetadata":{...},...}
```

**Without `alt=sse` it does not stream**: the complete answer arrives at once, as a JSON array with one
element. Function calls are sent whole, in the last frame.

### 2.7 /v1/batches

Asynchronous requests in MuxAI's own shape: requests are sent inline, not as an uploaded file. **It is not
compatible with the batch APIs of OpenAI, Anthropic or Google, and their SDK methods do not work.** The
price is the normal price; there is no batch discount.

| Rule | Value |
|---|---|
| Endpoints a batch may target | `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1/embeddings` (not `/v1beta`) |
| Requests per batch | 1 to 1,000, within the 20 MiB body limit |
| Waiting requests per workspace | 10,000, then 429 |
| `custom_id` | 1 to 64 characters, unique in the batch |
| Streaming | refused |
| Validation | one invalid request refuses the whole batch; `param` says which, e.g. `requests[0].body.messages` |
| Lifetime | requests not started 24 hours after creation are cancelled and not charged |
| Results | kept for 72 hours after completion, then 404. Requests and results are encrypted while stored |
| Visibility | only the API key that created it; every other key gets 404 |
| One request | ordinary price, limits and credit check; at most 8 minutes; started at most once |
| Rate-limited request | waits; fails with 429 only if it is larger than the whole token limit |
| Revoked key, suspended or removed owner, suspended workspace | requests that have not started are cancelled |

```
$ cat batch.json
{"endpoint":"/v1/chat/completions","requests":[
  {"custom_id":"a","body":{"model":"muxai-demo-small","max_tokens":5,"messages":[{"role":"user","content":"Hi [[demo:tokens=5]]"}]}},
  {"custom_id":"b","body":{"model":"muxai-demo-small","max_tokens":5,"messages":[{"role":"user","content":"Hi [[demo:error]]"}]}}]}

$ curl $MUXAI_API_URL/v1/batches -H "Authorization: Bearer $MUXAI_API_KEY" -H 'content-type: application/json' \
    -H 'Idempotency-Key: import-2026-12-23' -d @batch.json
{"id":"batch_p3Yc_4W4WeztroY_Q73lonJ5DVs3NESJ","object":"batch","endpoint":"/v1/chat/completions","status":"in_progress",
 "created_at":1797993299,"expires_at":1798079699,"completed_at":null,"results_deleted_at":null,
 "request_counts":{"total":2,"completed":0,"failed":0,"cancelled":0}}

$ curl $MUXAI_API_URL/v1/batches/batch_p3Yc_4W4WeztroY_Q73lonJ5DVs3NESJ -H "Authorization: Bearer $MUXAI_API_KEY"
{..."status":"completed",...,"completed_at":1797993302,"results_deleted_at":1798252502,
 "request_counts":{"total":2,"completed":1,"failed":1,"cancelled":0}}

$ curl $MUXAI_API_URL/v1/batches/batch_p3Yc_4W4WeztroY_Q73lonJ5DVs3NESJ/results -H "Authorization: Bearer $MUXAI_API_KEY"
{"id":"JjkcvBLX-XNt0wJU68XBNrv2","custom_id":"a","response":{"status_code":200,"request_id":"req_VdJ5kYIXbZDHs1gPRhq6grk3","body":{"id":"chatcmpl-VVsWHgvuiGmA-f5ziqjtl0xM","object":"chat.completion",...}},"error":null}
{"id":"VFUrEtJ1siaBQ0WoTbFnMtrq","custom_id":"b","response":{"status_code":502,"request_id":"req_T93QLi19ddftbZVJAU4ceHIE","body":{"error":{"message":"The model provider returned an error.","type":"server_error","param":null,"code":"upstream_error"}}},"error":null}
```

- `status`: `in_progress`, `cancelling`, `completed`, `cancelled`.
- Results are `application/x-ndjson`, one line per finished request, in the order sent. They can be read
  while the batch runs; before the first request finishes the body is empty. `body` is what the endpoint
  itself would have answered, errors included.
- A request that never got an answer has `"response": null` and an `error` with code `cancelled` (not
  started, not charged) or `interrupted` (cut off while running). An interrupted request is not repeated,
  because the model may have done the work; its credit stays held until resolved (section 3.1).
- A request that runs into the 8-minute limit without an answer also keeps its credit held.
- `POST .../cancel` drops requests that have not started. Running ones finish and are charged.
- List: `GET /v1/batches?limit=1..100&after={id}`, newest first, 20 by default, with `has_more`.
- Ignored parameters are not reported for batch requests.

`Idempotency-Key` (1 to 255 visible ASCII characters, optional) makes the POST safe to repeat: the same
key from the same API key returns the first batch. It never expires. Using it again with another endpoint or
other `custom_id`s is a 400:

```
{"error":{"message":"This key was already used for a different batch.","type":"invalid_request_error","param":"Idempotency-Key","code":"invalid_request"}}
```

**Known limit:** only the endpoint and the list of `custom_id`s are compared. If you change a request body
but keep the `custom_id`s and the key, you get the first batch back and the change is not noticed. Use a new
key for new content.

The generation endpoints and `/v1/embeddings` accept `Idempotency-Key` too, with other rules (section 3.9).

## 3. Cross-cutting behaviour

### 3.1 Charging and streaming

Credit for the maximum possible cost is **held** before the request starts. At the end the real cost is
charged once and the rest of the hold is returned, or the hold stays until someone has found out what
happened. The maximum follows from the prompt and the output limit, so a request without `max_tokens` holds
credit for the model's full output limit and may be refused with 402 although the answer would be cheap. Set an
output limit.

| What happened | HTTP | Charged | The hold |
|---|---|---|---|
| Refused before it started | 400, 401, 402, 403, 404, 413, 429, 503 | nothing | none, or returned at once |
| The model could not be reached, was at capacity, or answered with an error; no content sent to you | 502 | nothing | returned at once |
| Not streaming, the model failed with an error half-way | 502 | nothing | returned at once |
| **No answer in time**, no content sent to you (not streaming: also when it fell silent half-way) | 504 | nothing yet | **stays** until resolved |
| **You closed the connection** before any content, after the request had been passed on | - | nothing yet | **stays** until resolved |
| Streaming, failed or fell silent after content | 200, error inside the stream | prompt and the output already sent | rest returned |
| You closed the connection after the model had begun to answer (run for a stream; without streaming from the code) | - | prompt and the output so far | rest returned |
| Complete answer, but the reported token count is unusable (from the code, not run) | 200 | nothing yet | **stays** until resolved |

A stream you break off is charged only for what was delivered. Set a realistic output limit all the same:
where a model is served from a subscription, such a stream counts its whole maximum against that
supplier's capacity, which can leave less for your next requests.

Why a hold stays: the request was passed on and nobody reported what it used. The model may have done the
work, so it is not assumed to be free. The operator then either charges the usage that turns out to have
happened or returns the hold. There is no time limit for that decision.

What you see meanwhile: the available balance is lower by the held amount. Workspace admins see it as
**Reserved** on the Billing and Overview pages; it also counts against budgets and spending caps. The usage
list shows the request as failed with a charge of 0 and marks it **Credit held** with the amount. Members do not
see the balance. No API-key endpoint shows balance or holds. Run on the demo stack with `max_tokens: 1000`:

```
                                               available         reserved
before                                         14.970052100      0.000000000
502, the model answered with an error          14.970052100      0.000000000
connection closed before any content           14.969242350      0.000809750
504, no answer in time                         14.968398650      0.001618250
```

(Between the last two lines two other requests were charged 0.000035200.)

**After a timeout or a lost connection, do not repeat blindly.** Answers are not stored, so MuxAI cannot send the
first one again. Without an `Idempotency-Key` a repeated request is a new one, with its own hold and its own
charge. With the key (section 3.9) a repeat is not run twice; it runs again only when the first request was
refused, or failed with nothing charged and no hold left. To find out what happened:

1. Keep the `x-request-id` of the response (a 504 has it too; after a lost connection use the time).
2. Find the request in the usage list of the web app. It shows what was charged, or **Credit held** if that is
   still open. Without access to the list, ask a workspace admin.
3. Repeat only if a second charge is acceptable. A longer client timeout, streaming or a lower output limit makes
   another timeout less likely.

Switch off automatic retries where that matters: the OpenAI Node SDK repeats a 504 unless `maxRetries` is 0
(from its source, not run).

A 502 can also leave a hold: when MuxAI tried twice internally and the first try got no answer in time (from
the code, not run).

If the final token count is not reported, usage is estimated from the text. The response does not say so.

Before the first content a failed attempt may be repeated internally. Afterwards never: a partial answer is
not continued or replaced, and the model you asked for is never exchanged for another.

A failure after content, in each shape:

```
/v1/chat/completions    data: {"error":{"message":"The model provider returned an error.","type":"server_error","param":null,"code":"upstream_error"}}
                        (and no [DONE])
/v1/responses           event: response.failed
                        data: {...,"response":{...,"status":"failed","error":{"code":"upstream_error","message":"The model provider returned an error."},...,"usage":null}}
/v1/messages            event: error
                        data: {"type":"error","error":{"type":"api_error","message":"The model provider returned an error."}}
                        (and no message_stop)
/v1beta ...?alt=sse     data: {"error":{"code":502,"message":"The model provider returned an error.","status":"INTERNAL",...}}
```

No usage is sent in that case, although the part you received is charged. The charge is visible in the
usage pages of the web app. The OpenAI Node SDK raises an `APIError` with code `upstream_error` and no
status (checked).

### 3.2 Tool calling

Only functions that you run yourself. The four shapes are translated into each other; call arguments are
passed on as the model wrote them, so validate them. At most 128 tools per request. Function names: 1 to 64
letters, digits, `_`, `-` (128 on `/v1/messages`). The demo provider calls the first tool with generated
arguments:

```
$ curl ... -d '{"model":"muxai-demo-small","max_tokens":100,"messages":[{"role":"user","content":"Weather in Shiraz?"}],
    "tools":[{"type":"function","function":{"name":"get_weather","description":"Weather for a city",
      "parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}'
"message":{"role":"assistant","content":null,"refusal":null,"tool_calls":[{"id":"call_demo_1","type":"function",
  "function":{"name":"get_weather","arguments":"{\"city\":\"demo response\"}"}}]},"finish_reason":"tool_calls"
```

Send the result back as a `tool` message (chat), `function_call_output` (responses), `tool_result`
(messages) or `functionResponse` (Gemini). Results are text only. A Gemini response without an `id` answers the
oldest open call of that name.

If the arguments are not valid JSON, `/v1/messages` and Gemini, which need an object, deliver
`{"_invalid_arguments": "<the raw text>"}`.

### 3.3 Structured output

| Shape | JSON object | JSON schema |
|---|---|---|
| Chat | `response_format: {"type":"json_object"}` | `response_format: {"type":"json_schema","json_schema":{"name","schema","strict"}}` |
| Responses | `text.format: {"type":"json_object"}` | `text.format: {"type":"json_schema","name","schema","strict"}` |
| Messages | - | `output_config.format: {"type":"json_schema","schema"}` |
| Gemini | `responseMimeType: "application/json"` | the same plus `responseSchema` or `responseJsonSchema` |

```
$ curl ... -d '{"model":"muxai-demo-small","max_tokens":100,"messages":[{"role":"user","content":"json"}],
    "response_format":{"type":"json_schema","json_schema":{"name":"person","strict":true,"schema":{"type":"object",
      "properties":{"name":{"type":"string"},"age":{"type":"integer"}},"required":["name","age"],"additionalProperties":false}}}}'
"message":{"role":"assistant","content":"{\"name\":\"demo response\",\"age\":1}","refusal":null}
```

The gateway passes the schema on and does **not** check the answer against it. An answer cut by the output
limit is not valid JSON. Models without the capability refuse with `capability_unsupported`.

### 3.4 Images in the prompt

| Shape | Base64 | URL |
|---|---|---|
| Chat | `image_url.url` = `data:image/...;base64,...` | `image_url.url` |
| Responses | `input_image.image_url` = data URL | `input_image.image_url` |
| Messages | `source: {"type":"base64","media_type","data"}` | `source: {"type":"url","url"}` |
| Gemini | `inlineData: {"mimeType","data"}` | not supported |

- MuxAI has no separate image limit: the whole body may be 20 MiB, and base64 adds a third. The model may
  accept less.
- MuxAI does not fetch image URLs. They are passed on, so the URL must be readable from the internet.
- The model needs the vision capability; `muxai-demo-large` has it, `muxai-demo-small` does not:
  `{"error":{"message":"The requested model does not support: vision.","type":"invalid_request_error","param":null,"code":"capability_unsupported"}}`.
- An image counts as input tokens, as reported by whoever served the request. The hold assumes 2,500 tokens
  per image, and an answer without a usage report is charged with 800.
- Audio, video and PDF input is refused in every shape. Extract the text yourself; `/v1/messages` takes
  plain-text `document` blocks.

The demo provider accepts images, counts them and does **not** look at them. It reports 800 input tokens for each,
whatever the size. The same request with a 1x1 picture, in all four shapes (the last line of the answer and
the usage; without the picture it is 11 tokens):

```
$ curl ... -d '{"model":"muxai-demo-large","max_tokens":100,"messages":[{"role":"user","content":[
    {"type":"text","text":"What is this?"},{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0..."}}]}]}'
"Images in this request: 1 (image/png, 67 bytes). The demo provider does not look at them."

/v1/chat/completions    "usage":{"prompt_tokens":811,"completion_tokens":51,...}
/v1/messages            "usage":{"input_tokens":811,...,"output_tokens":51}
/v1/responses           "usage":{"input_tokens":811,...,"output_tokens":51,...}
/v1beta ...             "usageMetadata":{"promptTokenCount":811,...,"candidatesTokenCount":51,...}
```

This shows that images are accepted, passed on and counted, not that a real model understands them.

### 3.5 Finding out what a model can do

`GET /v1/models` and `GET /v1/models/{id}` give capabilities, token limits and your prices in the `muxai`
object (section 2.1); `GET /v1beta/models` gives the token limits and names the capabilities in
`description`. The web app shows the same on its models page. A request that needs something the model lacks
is refused before any charge, with `capability_unsupported`.

### 3.6 Errors

```
OpenAI     {"error":{"message","type","param","code"}}
Anthropic  {"type":"error","error":{"type","message"},"request_id"}
Gemini     {"error":{"code","message","status","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason","domain":"muxai"}]}}
```

The path decides the shape, also for errors such as 401 and 404. Branch on `code` (OpenAI) or
`details[0].reason` (Gemini, the same code in capitals); Anthropic's shape has no code, only the type.

| HTTP | `code` | OpenAI `type` | Anthropic `type` | Gemini `status` | Meaning |
|---|---|---|---|---|---|
| 400 | `invalid_request` | `invalid_request_error` | `invalid_request_error` | `INVALID_ARGUMENT` | wrong or unsupported field, prompt too long |
| 400 | `capability_unsupported` | `invalid_request_error` | `invalid_request_error` | `INVALID_ARGUMENT` | the model or the API cannot do this |
| 401 | `invalid_api_key` | `invalid_request_error` | `authentication_error` | `UNAUTHENTICATED` | see section 1 |
| 402 | `insufficient_credit` | `insufficient_quota` | `billing_error` | `RESOURCE_EXHAUSTED` | not enough credit for the maximum cost |
| 403 | `permission_denied` | `invalid_request_error` | `permission_error` | `PERMISSION_DENIED` | the key may not use this model, or the model has no price |
| 404 | `model_not_found` | `invalid_request_error` | `not_found_error` | `NOT_FOUND` | unknown or disabled model |
| 404 | `invalid_request` | `invalid_request_error` | `not_found_error` | `NOT_FOUND` | unknown path, wrong method, unknown batch |
| 409 | `idempotency_request_in_progress`, `idempotency_request_completed` | `invalid_request_error` | `invalid_request_error` | `ABORTED` | a repeated `Idempotency-Key` (section 3.9) |
| 422 | `idempotency_key_reused` | `invalid_request_error` | `invalid_request_error` | not checked | the key belongs to a different request |
| 413 | `invalid_request` | `invalid_request_error` | `request_too_large` | `INVALID_ARGUMENT` | body over 20 MiB |
| 429 | `rate_limit_exceeded` | `rate_limit_error` | `rate_limit_error` | `RESOURCE_EXHAUSTED` | request or token limit |
| 429 | `spend_limit_exceeded` | `insufficient_quota` | `rate_limit_error` | `RESOURCE_EXHAUSTED` | budget or spending cap of the workspace, member or key |
| 500 | `internal_error` | `server_error` | `api_error` | `INTERNAL` | fault in MuxAI |
| 502 | `upstream_error` | `server_error` | `api_error` | `INTERNAL` | the model failed |
| 503 | `no_eligible_route`, `provider_not_configured` | `service_unavailable_error` | `overloaded_error`, `api_error` | `UNAVAILABLE` | nobody can serve this model now |
| 503 | `service_unavailable` | `service_unavailable_error` | `overloaded_error` | `UNAVAILABLE` | limits cannot be checked right now |
| 504 | `upstream_timeout` | `server_error` | `timeout_error` | `DEADLINE_EXCEEDED` | the model did not answer in time; credit may stay held (section 3.1) |

- In Gemini's shape both 429 cases have the reason `LIMIT_EXCEEDED`; only the message differs.
- Missing credit is a 402. A client that waits for a 429 with the type `insufficient_quota` sees that only for
  budgets and spending caps. The OpenAI Node SDK does not retry a 402.
- On `/v1/batches` a key that was used for a different batch is a 400, not a 422.
- Validation stops at the first problem.

The console API under `/api` (signed-in session, not the API-key endpoints above) answers
`{"error":{"code","message","details"}}`. Two 409 codes there mean that nothing is wrong with the request:

| Code | Meaning | What to do |
|---|---|---|
| `CONCURRENT_CHANGE` | it collided with another change at the same moment | repeat the request |
| `SUPPLY_EXPENSES_BUSY` | operators only: the account's book is busy, usually because a month is being closed; an expense, reversal, purchase, renewal or cost rate was not recorded | try again after `details.retryAfterSeconds` |

Guarded actions of the console (operator approvals and the like, API keys, reseller transfers,
subscriptions, rights over a workspace, switching things on, supplier capacity) can also answer:

| HTTP | Code | Meaning | What to do |
|---|---|---|---|
| 403 | `SECOND_FACTOR_STEP_UP` | the user has a second factor and no code was entered in the last 15 minutes | enter a code, repeat the action |
| 403 | `SECOND_FACTOR_ENROLMENT_REQUIRED` | a platform operator without a second factor, where operators must have one | turn on two-step sign-in, repeat the action |

[Which actions](operations.md#second-factor). Among them, by route:

| Who | Route | Asks |
|---|---|---|
| Operator | `POST /api/admin/workspaces/:id/admin-invitation`, `.../:id/link-reseller`, `.../:id/reactivate` | always |
| Reseller | `POST /api/reseller/customers/:id/admin-invitation` | always |
| Workspace admin | `POST /api/workspaces/current/invitations`, `PATCH /api/workspaces/current/members/:userId` | when the body names a role other than `MEMBER` |
| Workspace admin | `POST /api/workspaces/current/invitations/:id/resend`, `POST /api/workspaces/current/members/:userId/reactivate` | always |
| Workspace admin | `PATCH /api/workspaces/current/api-keys/:id` | with any field other than `name` (`POST .../revoke` never asks) |
| Operator | `PATCH /api/admin/providers/:id` | `enabled` other than `false`, or `baseUrl`, `supplyType`, `supplyAgreementId` or `options` |
| Operator | `PATCH /api/admin/models/:id` | `enabled` other than `false` |
| Operator | `PATCH /api/admin/routes/:id` | `enabled` other than `false`, or `options` |
| Operator | `PATCH /api/admin/supply/pools/:id` | `status` other than `PAUSED` or `ARCHIVED`, `sharedOverflowAllowed` other than `false`, or `authorizedWorkspaceIds` or `dedicatedWorkspaceId` |
| Operator | `PUT /api/admin/supply/pools/:id/members/:accountId` | unless `enabled` is `false` (so also a change of `weight` or `priority`) |
| Operator | `POST /api/admin/supply/accounts/bulk` | `add_to_pool`, `enable_routing`, or a transition to `ACTIVE` |
| Operator | `PATCH /api/admin/supply/accounts/:id` | with `dedicatedWorkspaceId` |
| Operator | `PUT /api/admin/supply/workspace-profiles/:workspaceId`, `POST /api/admin/supply/routing/policies/:id/activate`, `POST /api/admin/supply/incidents/:id/resolve` | always |

"Asks" applies to users with a second factor, and to operators who must have one. In a `PATCH` a field
that is present counts, also with its old value: send only what changes.

Open by decision, among others: `PUT /api/admin/routing` (gateway routing weights), `quotaGroupId` and
`maxConcurrency` of a supply account, `PATCH /api/admin/supply/quota-groups/:id`, `maxConcurrency` of a
route, and `contextWindow` and `maxOutputTokens` of a model.

### 3.7 Rate limits

Administrators set request and token limits per workspace, member, key and model, over sliding windows of
1 minute to 30 days. The estimated maximum of a request counts first and is corrected to the real number at
the end.

```
HTTP/1.1 429 Too Many Requests
retry-after: 65
x-ratelimit-limit-requests: 1
x-ratelimit-remaining-requests: 0
x-ratelimit-reset-requests: 65s
x-muxai-limit-used: 1
x-muxai-limit-scope: workspace
x-muxai-limit-window: 1m
x-muxai-limit-reset-at: 2026-12-23T03:32:55.000Z
{"error":{"message":"Rate limit reached: 1 requests per 1m for this workspace.","type":"rate_limit_error","param":null,"code":"rate_limit_exceeded"}}
```

| Header | When |
|---|---|
| `retry-after` (seconds) | rate limits that free up with time; `service_unavailable`; `upstream_error` when the model asked for a pause |
| `x-should-retry: false` | budgets and spending caps; a single request larger than a whole token limit |

| `x-ratelimit-limit-requests` or `-tokens` | request and token limits, not budgets: the limit that refused |
| `x-ratelimit-remaining-requests` or `-tokens` | the same: what is left of it now. A token limit can refuse with some left, when the request needs more |
| `x-ratelimit-reset-requests` or `-tokens` | the same: seconds until this request would fit, such as `65s`, equal to `retry-after`. Absent when waiting cannot help |
| `x-muxai-limit-used` | the same: what is used in the window |
| `x-muxai-limit-scope`, `x-muxai-limit-window` | the same: `workspace`, `member`, `api_key` or `model`; `1m`, `5m`, `1h`, `1d`, `7d` or `30d` |
| `x-muxai-limit-reset-at` | the same: the reset as a UTC time |

The names are the same in every shape; there are no `anthropic-ratelimit-*` headers. They describe the one limit
that refused and are sent **on refusals only**: a successful response does not report the remaining quota.

A single request that counts for more tokens than the whole limit can never pass. It is refused without
`retry-after`, in every shape, and in a batch it fails instead of waiting:

```
HTTP/1.1 429 Too Many Requests
x-should-retry: false
x-ratelimit-limit-tokens: 1000
x-ratelimit-remaining-tokens: 1000
x-muxai-limit-used: 0
x-muxai-limit-scope: workspace
x-muxai-limit-window: 1m
{"error":{"message":"This single request counts as up to 2025 tokens, more than the whole limit of 1000 tokens per 1m for this workspace. Waiting does not help: lower the maximum output tokens or shorten the prompt.","type":"rate_limit_error","param":null,"code":"rate_limit_exceeded"}}
```

The OpenAI Node SDK sends such a request once and raises `RateLimitError` (checked).

### 3.8 Request IDs, sizes and timeouts

| | |
|---|---|
| Request ID | response header `x-request-id`. For generation requests it is `req_...`, always created by MuxAI, and is the ID in your usage records. On other calls, and on errors raised before the request is accepted (401, 404, 413), your own `x-request-id` (8-64 letters, digits, `.`, `_`, `-`) is returned, else a UUID. On these errors the ID is in the server log only |
| Body | 20 MiB, JSON, at most 64 levels deep |
| Prompt | must fit the model's context window with the requested output; checked with an estimate before any charge |
| Output | the model's limit; asking for more is a 400. Without a limit in the request, the model's maximum |
| First content | 60 seconds by default, then 504 |
| Silence between two parts of a stream | 60 seconds by default, then an error inside the stream |
| Whole request | 10 minutes by default |
| Keep-alive in streams | none is sent |

The operator can change the timeouts per model.

### 3.9 `Idempotency-Key`

Send a header of 1 to 255 visible ASCII characters with `/v1/chat/completions`, `/v1/responses`,
`/v1/embeddings`, `/v1/messages` or the Gemini generate methods. The key counts per workspace for 24 hours,
together with the API key, the endpoint and the body (field order and white space do not matter).

| A second request with the same key | Answer |
|---|---|
| Same request, the first still in flight or its hold not yet closed | 409 `idempotency_request_in_progress`, `retry-after: 1` |
| Same request, the first finished (completed, partial, cut off, or failed with an unknown outcome, a charge or a hold) | 409 `idempotency_request_completed` |
| Another body, endpoint or API key of the workspace | 422 `idempotency_key_reused` |
| Same request, the first was refused, or failed with nothing charged and no hold left | runs as a new request |

Nothing is held, reserved or sent for a refused repeat, and **answers are not stored**: the 409 says what
happened, not what was answered. The completed and reused refusals carry `x-should-retry: false`.

| Response header of the 409 | Value |
|---|---|
| `x-muxai-original-request-id` | the first request's ID; on a completed one `x-request-id` carries it too |
| `x-muxai-original-status` | completed refusal: `completed`, `partial`, `failed` or `interrupted` |
| `x-muxai-original-charge-nano-usd` | completed refusal: integer nano-USD, before any refund. **Absent while the charge is not final** (usage unknown, an operator has yet to decide). Absent never means free |

Run on the demo provider:

```
first                  200
same key, same body    409  x-muxai-original-status: completed  x-muxai-original-charge-nano-usd: 21600
{"error":{"message":"The request with this key was completed; it was charged 21600 nano-USD. It is not run
again and nothing was charged for this one. Answers are not stored. Request ID: req_...","type":"invalid_request_error",
"param":"Idempotency-Key","code":"idempotency_request_completed"}}
same key, other body   422  "code":"idempotency_key_reused"
```

On `/v1/messages` the same 409 has Anthropic's shape (type `invalid_request_error`); on Gemini paths it has
`"status":"ABORTED"` and the reason `IDEMPOTENCY_REQUEST_COMPLETED`. The 422 was run on the OpenAI path only.
`/v1/batches` keeps its own rule: the same key returns the first batch.

**Interrupted requests.** If the server process handling a request dies, the worker cleans up later. If
nothing was sent to a model (the request is marked just before every such call), the held credit is returned
automatically when the hold expires (15 minutes by default), the record is closed as failed and the key is
free again. Anything that may have been sent stays held until an operator decides; its record is closed as
`INTERRUPTED` with settlement `UNKNOWN` after several times the longest route timeout plus ten minutes, no
usage is invented, and the key is never run again. Until then a repeat is answered
`idempotency_request_in_progress`.

## 4. Compatibility gaps

**Supported** = works. **Ignored** = accepted without effect. **Refused** = 400. **Missing** = no such
endpoint (404) or field. `-` = that API has no such feature here.

### Requests

| Feature | Chat Completions | Responses | Messages | Gemini |
|---|---|---|---|---|
| Text, system prompt, multi-turn | Supported | Supported | Supported | Supported |
| Streaming | Supported | Supported | Supported, no `ping` | Supported with `alt=sse` only |
| Your own functions | Supported, up to 128 | Supported, up to 128 | Supported, up to 128 | Supported, up to 128 per tool object |
| Built-in tools (web search, code, files, computer use, MCP) | Refused | Refused | Refused; `mcp_servers` Ignored | Refused |
| Custom (free-form) tools | Refused | Refused | - | - |
| JSON schema output | Supported, not verified by MuxAI | same | same | same |
| Image input, base64 | Supported | Supported | Supported | Supported |
| Image input, URL | Supported | Supported | Supported | Refused (`fileData`) |
| Image `detail` | Ignored, not named | Ignored, not named | - | - |
| Audio or video input | Refused | Refused | Refused | Refused |
| PDF or uploaded file input | Refused | Refused | Refused | Refused |
| Images in tool results | Refused | Refused | Refused | Ignored, not named |
| Audio or image output | Refused | Refused | - | Refused |
| Several answers (`n`, `candidateCount`) | Refused | - | - | Refused |
| Log probabilities | Refused | Refused | - | **Ignored** |
| `logit_bias` | Ignored | - | - | - |
| `top_k` | - | - | Ignored | Ignored |
| Prompt cache control | Ignored | Ignored | Ignored, not named inside blocks | Refused (`cachedContent`) |
| Reasoning effort | Depends on the model | Depends on the model | `output_config.effort`, depends on the model | `thinkingLevel`, depends on the model |
| Reasoning budget | - | - | Ignored (`thinking`) | Ignored (`thinkingBudget`) |
| Reasoning text in the answer | Missing, counted and charged | same | same | same |
| Signed or encrypted reasoning passed back | - | Dropped | Dropped | Dropped |
| Matched stop sequence reported | - | - | Missing: `end_turn`, `null` | - |
| Safety settings | - | - | - | **Ignored** |
| Service tier, metadata, end-user ID | Ignored | Ignored | Ignored | Ignored (`labels`) |
| Stored responses, `previous_response_id`, conversations | `store` Ignored | Refused, `store` Ignored | - | - |
| Background mode | - | Refused | - | - |
| Beta or version headers | - | - | Not read | - |
| `Idempotency-Key` | Supported (section 3.9) | Supported | Supported | Supported |

### Endpoints

| Missing | Effect |
|---|---|
| `/v1/completions`, `/v1/moderations` | 404 |
| `/v1/images/*`, `/v1/audio/*`, video | 404. Media is available in the AI Studio of the web app only, not with an API key |
| `/v1/files`, `/v1/vector_stores`, `/v1/assistants`, `/v1/threads`, `/v1/conversations`, `/v1/fine_tuning/*`, `/v1/realtime` | 404 |
| `GET /v1/responses/{id}` | 404, nothing is stored |
| `/v1/messages/count_tokens`, `/v1/messages/batches` | 404 |
| Gemini `countTokens`, `embedContent`, `batchEmbedContents`, `predict`, `/v1beta/files`, `/v1beta/cachedContents`, `/v1beta/openai` | 404 |
| Gemini methods under `/v1` (`/v1/models/{id}:generateContent`, `:streamGenerateContent`) | 404 in OpenAI's error shape; use `/v1beta` (section 5) |
| OpenAI's file-based batches | `/v1/batches` exists with a **different** request and result format |
| Anthropic's model list format | `/v1/models` always answers in the OpenAI format |

### Discovery and limits

| Feature | OpenAI and Anthropic paths | Gemini paths |
|---|---|---|
| Capabilities, token limits | Supported, in MuxAI's own `muxai` object on `/v1/models` | Token limits in Gemini's fields; capabilities as text in `description` |
| Prices | Supported, `muxai.prices` | Missing, use `/v1/models` |
| Whether a model takes a reasoning setting | Missing | Missing |
| Remaining quota headers | `x-ratelimit-*` on refusals only (section 3.7); `anthropic-ratelimit-*` Missing | `x-ratelimit-*` on refusals only |
| `retry-after` on 429 | Supported; left out when waiting cannot help | same |
| Balance or open holds with an API key | Missing | Missing |

### Differences in what works

- Model IDs are MuxAI's. Vendor model names work only if the operator created a model with that ID.
- Token counts come from whoever served the request, or from an estimate. They are not comparable between
  models.
- Missing credit is a 402, see section 3.6.
- `created` in the model list is the date the model was added to MuxAI.
- System messages in the middle of a conversation are accepted; what a model makes of them differs.

## 5. Existing tools and SDKs

Change the base URL and the key, and use a model ID from `/v1/models`.

| Client | Base URL | Key |
|---|---|---|
| OpenAI SDKs and OpenAI-compatible tools | `http://127.0.0.1:4000/v1` | `OPENAI_BASE_URL`, `OPENAI_API_KEY`, or the constructor |
| Anthropic SDKs and Anthropic-compatible tools | `http://127.0.0.1:4000` (without `/v1`) | usually `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` (sent as `x-api-key`) or `ANTHROPIC_AUTH_TOKEN` (sent as a bearer token) |
| Gemini clients | `http://127.0.0.1:4000`, **API version pinned to `v1beta`** | depends on the client; sent as `x-goog-api-key` |

```js
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:4000/v1', apiKey: process.env.MUXAI_API_KEY });
```

```js
import Anthropic from '@anthropic-ai/sdk';
const client = new Anthropic({ baseURL: 'http://127.0.0.1:4000', apiKey: process.env.MUXAI_API_KEY });
```

```js
import { GoogleGenAI } from '@google/genai';
const client = new GoogleGenAI({
  apiKey: process.env.MUXAI_API_KEY,
  apiVersion: 'v1beta', // required
  httpOptions: { baseUrl: 'http://127.0.0.1:4000' },
});
```

**Gemini clients must use `v1beta`.** MuxAI has the Gemini endpoints under `/v1beta` only; `/v1/models` is the
OpenAI model list. Without `apiVersion: 'v1beta'`, `@google/genai` 3.12.0 called `/v1`: generating answered 404
with an error in OpenAI's shape, and `models.list()` returned an **empty list without any error**.

What was actually run:

| | Status |
|---|---|
| cURL: every endpoint in this document | run |
| PowerShell, Python (standard library), JavaScript `fetch` | run, see [api-examples](api-examples/README.md) |
| Image input in all four shapes (section 3.4) and the headers of a refused request (section 3.7), sent with JavaScript `fetch` | run |
| OpenAI Node SDK: chat, streaming, embeddings, errors ([script](../tests/examples/openai-sdk.mjs)) | run |
| OpenAI Node SDK configured by `OPENAI_BASE_URL` and `OPENAI_API_KEY`: responses, streamed responses, model list and extension, failure inside a stream, no retry of a request that is too large | run |
| Anthropic JavaScript SDK (`@anthropic-ai/sdk` 1.25.0), results below | run by ASTRA |
| Google Gen AI JavaScript SDK (`@google/genai` 3.12.0) with `v1beta`, results below | run by ASTRA |
| OpenAI Python SDK (`openai` 3.76.1, Python 3.14.5), results below | run by ASTRA |
| Anthropic Python SDK (`anthropic` 2.25.0, Python 3.14.5): single answer with usage, stream (`text_stream`, `get_final_message()`), unknown model (`NotFoundError`, 404) | run by ASTRA |
| OpenAI and Anthropic SDKs for languages other than JavaScript and Python, Google SDKs for languages other than JavaScript | **not run** |
| AI coding tools (editor extensions, terminal agents) | **not run.** None was tried against this build |

| Call | Anthropic JavaScript SDK | Google Gen AI JavaScript SDK |
|---|---|---|
| Single answer | works, with usage | works, with usage |
| System prompt | works, also with several turns and content blocks | works, with output limit and temperature |
| Stream | works, `messages.stream(...).finalMessage()` | works, total usage on the last chunk |
| Tool call | works, `tool_use` block | works, `functionCalls` |
| Unknown model | `NotFoundError`, 404, `not_found_error` | `ApiError`, 404 |
| Failure inside a stream | `APIError`, type `api_error` | not run |
| Key as a bearer token (`authToken`) | works | - |
| Model list | works, 3 models; entries have the OpenAI fields | works, 2 chat models |
| Token counting | 404 | 404 |
| Embeddings | - | 404, use `/v1/embeddings` |

| Call | OpenAI Python SDK |
|---|---|
| Chat completion | works, with usage |
| Chat stream with `include_usage` | works, usage in the stream |
| Tool call | works, `finish_reason` is `tool_calls` |
| Response, single and streamed | works, with usage; the last event is `response.completed` |
| Embeddings, two inputs | works, 2 vectors of 256 numbers, with usage |
| Model list | works, 3 models |
| Unknown model | `NotFoundError`, 404, `model_not_found` |
| Invalid key | `AuthenticationError`, 401 |
| Failure inside a stream | `APIError`, "The model provider returned an error." |

The Python clients were created with `max_retries=0`, so their automatic retries were not exercised.

All runs used the demo provider. A tool that supports a custom base URL may work, but expect trouble where it
depends on something in section 4. Likely points for coding tools: more than 128 tools, built-in or
free-form tools, images or PDF files in tool results, token counting, reasoning that must be passed back
signed, and prompt caching to keep costs down.

## 6. What customers never see

- Which supplier or route served a request, how many attempts it took, and why one was chosen. The answer
  carries the model ID you asked for.
- Supplier names, addresses, credentials, supplier costs and margins. Error texts from suppliers are
  replaced by general ones; the details go to the operator's log.
- Requests of other workspaces. An ID that is not yours answers like one that does not exist.

Prompts and answers of API requests are not stored, except the contents of batches until their results are
deleted. Usage records hold token counts, the model, the key and the charge.
