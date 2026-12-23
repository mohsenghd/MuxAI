# Provider matrix

Generated from `packages/gateway/src/provider-matrix.ts`. **No real vendor has ever been called from
this build.** Every vendor adapter was written from the official documentation and tested against a
local mock only. Treat each one as unverified until you have tested it with your own key.

| Provider | Kind | Status | Default base URL | Documentation read on |
|---|---|---|---|---|
| Local demo provider | `demo` | Local demo fixture | `demo://local` | - |
| OpenAI | `openai` | Implemented but unverified | `https://api.openai.com/v1` | 2026-12-23 |
| Anthropic | `anthropic` | Implemented but unverified | `https://api.anthropic.com` | 2026-12-23 |
| Google Gemini | `gemini` | Implemented but unverified | `https://generativelanguage.googleapis.com/v1beta` | 2026-12-23 |
| DeepSeek | `deepseek` | Implemented but unverified | `https://api.deepseek.com` | 2026-12-23 |
| xAI | `xai` | Implemented but unverified | `https://api.x.ai/v1` | 2026-12-23 |
| Mistral AI | `mistral` | Implemented but unverified | `https://api.mistral.ai/v1` | 2026-12-23 |
| Qwen (Alibaba Cloud Model Studio) | `qwen` | Implemented but unverified | entered by the operator | 2026-12-23 |
| OpenRouter | `openrouter` | Implemented but unverified | `https://openrouter.ai/api/v1` | 2026-12-23 |
| OpenAI-compatible server | `openai_compatible` | Implemented but unverified | entered by the operator | 2026-12-23 |
| Azure OpenAI | `azure_openai` | Not implemented | - | - |
| Amazon Bedrock | `bedrock` | Not implemented | - | - |
| Google Vertex AI | `vertex` | Not implemented | - | - |

## Notes and sources

### Local demo provider

- Generates labelled placeholder answers and media. Not available in live mode.

### OpenAI

- Images and transcription only: the Videos API was shut down on 2026-09-24 and the speech models shut down on 2027-01-06.
- Source: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
- Source: https://developers.openai.com/api/docs/guides/prompt-caching/
- Source: https://developers.openai.com/api/reference/resources/images/methods/generate
- Source: https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create

### Anthropic

- API version 2026-10-21 does not take temperature and top_p. Set the option anthropicVersion to 2023-06-01 for older models that do.
- Source: https://platform.claude.com/docs/en/api/messages/create
- Source: https://platform.claude.com/docs/en/api/versioning
- Source: https://platform.claude.com/docs/en/build-with-claude/streaming

### Google Gemini

- Uses generateContent, which Google lists as legacy but supported.
- Models before Gemini 3 reject reasoning_effort; add it to omitParameters for their routes.
- Source: https://aistudio.google.com/api-reference/generate-content/stream-generate-content
- Source: https://aistudio.google.com/docs/thought-signatures.md?generate-content=true
- Source: https://aistudio.google.com/docs/api-errors.md?generate-content=true

### DeepSeek

- Documents JSON mode, but no JSON schema output: disable structured output on routes.
- Source: https://api-docs.deepseek.com/
- Source: https://api-docs.deepseek.com/api/create-chat-completion

### xAI

- The newer API reference names https://api.grok.com/v1; the chat completions pages use this host.
- xAI has deprecated chat completions in favour of its Responses API.
- Source: https://docs.x.ai/developers/rest-api-reference/inference/chat-completions
- Source: https://docs.grok.com/developers/model-capabilities/legacy/chat-completions

### Mistral AI

- The wire format of JSON schema output could not be confirmed: disable structured output on routes until it is tested.
- Source: https://docs.mistral.ai/api/endpoint/chat

### Qwen (Alibaba Cloud Model Studio)

- The address contains your workspace ID and region: https://{WorkspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1. Keys work only in their own region.
- Source: https://help.aliyun.com/en/model-studio/compatibility-of-openai-with-dashscope

### OpenRouter

- OpenRouter chooses the upstream host itself. MuxAI never sends its model fallback list, so the model stays the requested one.
- Source: https://openrouter.ai/docs/api-reference/overview
- Source: https://openrouter.ai/docs/api-reference/streaming
- Source: https://openrouter.ai/docs/api-reference/limits

### OpenAI-compatible server

- Servers differ: check usage reporting and the accepted parameters before use.
- Source: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create

### Azure OpenAI

- No adapter in this version.

### Amazon Bedrock

- No adapter in this version.

### Google Vertex AI

- No adapter in this version.
