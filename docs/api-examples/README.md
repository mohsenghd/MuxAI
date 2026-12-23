# API examples

Each script below was run against a local demo stack; the output shown is what it printed. IDs and
timestamps differ from run to run. No model was called: the demo provider wrote the answers. The
embedding output is cut after 200 bytes.

Set the key first (and `MUXAI_API_URL` when the API is not on http://127.0.0.1:4000). Create a key
under **API Access**; the demo keys are in `.local\demo-credentials.txt`.

```powershell
$env:MUXAI_API_KEY = '<your key>'
```

## Endpoints used

| Endpoint | Shape |
|---|---|
| `GET /v1/models` | OpenAI |
| `POST /v1/chat/completions` | OpenAI, streamed or not |
| `POST /v1/embeddings` | OpenAI |
| `POST /v1/messages` | Anthropic, key in `x-api-key` |

This table lists what the scripts in `tests/examples` use. For every endpoint, with executed examples
for `/v1/responses`, `/v1/batches` and the Gemini-style `/v1beta/models` as well, see the
[API reference](../api-reference.md).

## Errors

OpenAI-shaped endpoints answer `{"error":{"message","type","param","code"}}`. `/v1/messages` answers
`{"type":"error","error":{"type","message"},"request_id"}`. Observed on the same stack:

Unknown model:

```
{"error":{"message":"The requested model does not exist or is not available.","type":"invalid_request_error","param":"model","code":"model_not_found"}}
HTTP 404
```

Wrong or revoked key:

```
{"error":{"message":"Missing, invalid, revoked or expired API key.","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}
HTTP 401
```

Missing field:

```
{"error":{"message":"Invalid value for 'messages': Invalid input: expected array, received undefined","type":"invalid_request_error","param":"messages","code":"invalid_request"}}
HTTP 400
```

Not enough credit for the maximum cost:

```
{"error":{"message":"Insufficient credit for the maximum cost of this request.","type":"insufficient_quota","param":null,"code":"insufficient_credit"}}
HTTP 402
```

Anthropic shape, missing field:

```
{"type":"error","error":{"type":"invalid_request_error","message":"Invalid value for 'max_tokens': Invalid input: expected number, received undefined"},"request_id":"req_nEVvUUMRHI0M5AhKkUaTat81"}
HTTP 400
```

## Model list

Each entry of `GET /v1/models` also carries a `muxai` object with the model's name, kind, capabilities,
token limits and your prices. The `## models` outputs below were captured before that object was added,
so they show only the OpenAI fields. The shape of one entry now, taken from the
[API reference](../api-reference.md#21-get-v1models) and not captured by these scripts:

```json
{"id":"muxai-demo-small","object":"model","created":1797994088,"owned_by":"muxai",
 "muxai":{"display_name":"MuxAI Demo Small (local demo fixture)","kind":"chat","demo":true,
  "capabilities":{"streaming":true,"tools":true,"structured_output":true,"vision":false,"embeddings":false},
  "context_window":32000,"max_output_tokens":4096,
  "prices":{"currency":"USD",
   "per_million_tokens":{"input":"0.200000000","cached_input":"0.020000000","cache_write":"0.250000000","output":"0.800000000"},
   "per_unit":{}}}}
```

## cURL

Script: [tests/examples/chat.sh](../../tests/examples/chat.sh)

```
bash tests/examples/chat.sh
```

Output:

```text
## models
{"object":"list","data":[{"id":"muxai-demo-embed","object":"model","created":1797989413,"owned_by":"muxai"},{"id":"muxai-demo-large","object":"model","created":1797989413,"owned_by":"muxai"},{"id":"muxai-demo-small","object":"model","created":1797989413,"owned_by":"muxai"}]}
## chat completion
{"id":"chatcmpl-EE0aj0OIjYidWafAKcADe22M","object":"chat.completion","created":1797989747,"model":"muxai-demo-small","choices":[{"index":0,"message":{"role":"assistant","content":"This is a demo response from the local MuxAI demo provider. No AI model was call","refusal":null},"logprobs":null,"finish_reason":"stop"}],"usage":{"prompt_tokens":15,"completion_tokens":20,"total_tokens":35,"prompt_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}
## streamed chat completion
data: {"id":"chatcmpl-em2ZIP3054dbScaeWdsugEjf","object":"chat.completion.chunk","created":1797989747,"model":"muxai-demo-small","choices":[{"index":0,"delta":{"role":"assistant","content":""},"logprobs":null,"finish_reason":null}],"usage":null}

data: {"id":"chatcmpl-em2ZIP3054dbScaeWdsugEjf","object":"chat.completion.chunk","created":1797989747,"model":"muxai-demo-small","choices":[{"index":0,"delta":{"content":"This is a demo response "},"logprobs":null,"finish_reason":null}],"usage":null}

data: {"id":"chatcmpl-em2ZIP3054dbScaeWdsugEjf","object":"chat.completion.chunk","created":1797989747,"model":"muxai-demo-small","choices":[{"index":0,"delta":{"content":"from the"},"logprobs":null,"finish_reason":null}],"usage":null}

data: {"id":"chatcmpl-em2ZIP3054dbScaeWdsugEjf","object":"chat.completion.chunk","created":1797989747,"model":"muxai-demo-small","choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}],"usage":null}

data: {"id":"chatcmpl-em2ZIP3054dbScaeWdsugEjf","object":"chat.completion.chunk","created":1797989747,"model":"muxai-demo-small","choices":[],"usage":{"prompt_tokens":14,"completion_tokens":8,"total_tokens":22,"prompt_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}

data: [DONE]

## embeddings (first 200 bytes)
{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.1563858105428061,0,0,0,0,0,0,0,0,0.1563858105428061,0,0,0,0,0.1563858105428061,0,0,0,0,0,
## Anthropic-style message
{"id":"msg_C5BRLtfkJGWFoBVd1Pe7-Vu5","type":"message","role":"assistant","model":"muxai-demo-small","content":[{"type":"text","text":"This is a demo response from the local MuxAI demo provider. No AI model was call"}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":15,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":20}}
## error: unknown model
{"error":{"message":"The requested model does not exist or is not available.","type":"invalid_request_error","param":"model","code":"model_not_found"}}
HTTP 404
## error: wrong key
{"error":{"message":"Missing, invalid, revoked or expired API key.","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}
HTTP 401
```

## PowerShell

Script: [tests/examples/chat.ps1](../../tests/examples/chat.ps1)

```
powershell -ExecutionPolicy Bypass -File .\tests\examples\chat.ps1
```

Output:

```text
## models
muxai-demo-embed
muxai-demo-large
muxai-demo-small
## chat completion
This is a demo response from the local MuxAI demo provider. No AI model was call
tokens: 15 in, 20 out
## streamed chat completion
This is a demo response from the
## embeddings
dimensions: 256
## error: unknown model
HTTP 404
```

## Python

Script: [tests/examples/chat.py](../../tests/examples/chat.py)

```
python tests/examples/chat.py
```

Output:

```text
This is a demo response from the local MuxAI demo provider. No AI model was call
15 in, 20 out
This is a demo response from the local MuxAI demo provider. No AI model was call
404 model_not_found
```

## JavaScript

Script: [tests/examples/fetch.mjs](../../tests/examples/fetch.mjs)

```
node tests/examples/fetch.mjs
```

Output:

```text
This is a demo response from the local MuxAI demo provider. No AI model was call
15 in, 20 out
This is a demo response from the local MuxAI demo provider. No AI model was call
404 model_not_found
```

## OpenAI SDK

Script: [tests/examples/openai-sdk.mjs](../../tests/examples/openai-sdk.mjs)

```
node tests/examples/openai-sdk.mjs
```

Output:

```text
This is a demo response from the local MuxAI demo provider. No AI model was call
35 tokens
This is a demo response from the local MuxAI demo provider. No AI model was call
dimensions: 256
404 model_not_found
```
