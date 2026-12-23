// What is known about each provider kind, with the official page every value was read from. A value that
// could not be confirmed is left out. No live provider has been called from this build: all of
// them are implemented from documentation and tested against a local mock only.
import type { ProviderKind } from '@muxai/contracts';

export interface ProviderFacts {
  label: string;
  /**
   * live_unverified: adapter exists, never run against the real service. demo: local fixture.
   * planned: no adapter in this build.
   */
  status: 'live_unverified' | 'demo' | 'planned';
  /** `null` = differs per customer or not confirmed; the operator has to enter it. */
  baseUrl: string | null;
  /** Used unless the provider or route sets the same option. */
  options: Record<string, unknown>;
  /** Official pages read on `checkedOn`. */
  sources: string[];
  checkedOn: string | null;
  /** For the operator. */
  notes: string[];
}

const CHECKED = '2026-12-23';
const planned = (label: string, note: string): ProviderFacts => ({
  label,
  status: 'planned',
  baseUrl: null,
  options: {},
  sources: [],
  checkedOn: null,
  notes: [note],
});

export const PROVIDER_MATRIX: Record<ProviderKind, ProviderFacts> = {
  demo: {
    label: 'Local demo provider',
    status: 'demo',
    baseUrl: 'demo://local',
    options: {},
    sources: [],
    checkedOn: null,
    notes: ['Generates labelled placeholder answers and media. Not available in live mode.'],
  },
  openai: {
    label: 'OpenAI',
    status: 'live_unverified',
    baseUrl: 'https://api.openai.com/v1',
    options: { maxTokensParam: 'max_completion_tokens' },
    sources: [
      'https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create',
      'https://developers.openai.com/api/docs/guides/prompt-caching/',
      'https://developers.openai.com/api/reference/resources/images/methods/generate',
      'https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create',
    ],
    checkedOn: CHECKED,
    notes: [
      'Images and transcription only: the Videos API was shut down on 2026-09-24 and the speech models shut down on 2027-01-06.',
    ],
  },
  anthropic: {
    label: 'Anthropic',
    status: 'live_unverified',
    baseUrl: 'https://api.anthropic.com',
    options: {},
    sources: [
      'https://platform.claude.com/docs/en/api/messages/create',
      'https://platform.claude.com/docs/en/api/versioning',
      'https://platform.claude.com/docs/en/build-with-claude/streaming',
    ],
    checkedOn: CHECKED,
    notes: [
      'API version 2026-10-21 does not take temperature and top_p. Set the option anthropicVersion to 2023-06-01 for older models that do.',
    ],
  },
  gemini: {
    label: 'Google Gemini',
    status: 'live_unverified',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    options: {},
    sources: [
      'https://aistudio.google.com/api-reference/generate-content/stream-generate-content',
      'https://aistudio.google.com/docs/thought-signatures.md?generate-content=true',
      'https://aistudio.google.com/docs/api-errors.md?generate-content=true',
    ],
    checkedOn: CHECKED,
    notes: [
      'Uses generateContent, which Google lists as legacy but supported.',
      'Models before Gemini 3 reject reasoning_effort; add it to omitParameters for their routes.',
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    status: 'live_unverified',
    baseUrl: 'https://api.deepseek.com',
    options: {
      omitParameters: ['seed', 'parallel_tool_calls', 'frequency_penalty', 'presence_penalty'],
    },
    sources: [
      'https://api-docs.deepseek.com/',
      'https://api-docs.deepseek.com/api/create-chat-completion',
    ],
    checkedOn: CHECKED,
    notes: ['Documents JSON mode, but no JSON schema output: disable structured output on routes.'],
  },
  xai: {
    label: 'xAI',
    status: 'live_unverified',
    baseUrl: 'https://api.x.ai/v1',
    options: {},
    sources: [
      'https://docs.x.ai/developers/rest-api-reference/inference/chat-completions',
      'https://docs.grok.com/developers/model-capabilities/legacy/chat-completions',
    ],
    checkedOn: CHECKED,
    notes: [
      'The newer API reference names https://api.grok.com/v1; the chat completions pages use this host.',
      'xAI has deprecated chat completions in favour of its Responses API.',
    ],
  },
  mistral: {
    label: 'Mistral AI',
    status: 'live_unverified',
    baseUrl: 'https://api.mistral.ai/v1',
    options: { includeUsage: false, omitParameters: ['seed'] },
    sources: ['https://docs.mistral.ai/api/endpoint/chat'],
    checkedOn: CHECKED,
    notes: [
      'The wire format of JSON schema output could not be confirmed: disable structured output on routes until it is tested.',
    ],
  },
  qwen: {
    label: 'Qwen (Alibaba Cloud Model Studio)',
    status: 'live_unverified',
    baseUrl: null,
    options: {},
    sources: ['https://help.aliyun.com/en/model-studio/compatibility-of-openai-with-dashscope'],
    checkedOn: CHECKED,
    notes: [
      'The address contains your workspace ID and region: https://{WorkspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1. Keys work only in their own region.',
    ],
  },
  openrouter: {
    label: 'OpenRouter',
    status: 'live_unverified',
    baseUrl: 'https://openrouter.ai/api/v1',
    options: { healthPath: '/key' },
    sources: [
      'https://openrouter.ai/docs/api-reference/overview',
      'https://openrouter.ai/docs/api-reference/streaming',
      'https://openrouter.ai/docs/api-reference/limits',
    ],
    checkedOn: CHECKED,
    notes: [
      'OpenRouter chooses the upstream host itself. MuxAI never sends its model fallback list, so the model stays the requested one.',
    ],
  },
  openai_compatible: {
    label: 'OpenAI-compatible server',
    status: 'live_unverified',
    baseUrl: null,
    options: {},
    sources: [
      'https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create',
    ],
    checkedOn: CHECKED,
    notes: ['Servers differ: check usage reporting and the accepted parameters before use.'],
  },
  azure_openai: planned('Azure OpenAI', 'No adapter in this version.'),
  bedrock: planned('Amazon Bedrock', 'No adapter in this version.'),
  vertex: planned('Google Vertex AI', 'No adapter in this version.'),
};
