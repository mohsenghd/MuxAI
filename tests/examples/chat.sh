# cURL (bash, or Git Bash on Windows). Set MUXAI_API_URL and MUXAI_API_KEY first.
API="${MUXAI_API_URL:-http://127.0.0.1:4000}"
AUTH="Authorization: Bearer ${MUXAI_API_KEY:?set MUXAI_API_KEY}"

echo '## models'
curl -sS "$API/v1/models" -H "$AUTH"
echo

echo '## chat completion'
curl -sS "$API/v1/chat/completions" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"model":"muxai-demo-small","messages":[{"role":"user","content":"Say hello. [[demo:tokens=20]]"}],"max_tokens":50}'
echo

echo '## streamed chat completion'
curl -sS -N "$API/v1/chat/completions" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"model":"muxai-demo-small","messages":[{"role":"user","content":"Say hello. [[demo:tokens=8]]"}],"max_tokens":50,"stream":true,"stream_options":{"include_usage":true}}'

echo '## embeddings (first 200 bytes)'
curl -sS "$API/v1/embeddings" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"model":"muxai-demo-embed","input":"invoice rules"}' | head -c 200
echo

echo '## Anthropic-style message'
curl -sS "$API/v1/messages" -H "x-api-key: $MUXAI_API_KEY" -H 'anthropic-version: 2023-06-01' -H 'Content-Type: application/json' \
  -d '{"model":"muxai-demo-small","max_tokens":50,"messages":[{"role":"user","content":"Say hello. [[demo:tokens=20]]"}]}'
echo

echo '## error: unknown model'
curl -sS -w '\nHTTP %{http_code}\n' "$API/v1/chat/completions" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"model":"no-such-model","messages":[{"role":"user","content":"hi"}]}'

echo '## error: wrong key'
curl -sS -w '\nHTTP %{http_code}\n' "$API/v1/models" -H 'Authorization: Bearer not-a-key'
