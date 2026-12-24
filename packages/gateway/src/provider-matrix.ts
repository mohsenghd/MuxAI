// What is known about each provider kind, with the official page every value was read from. A value that
// could not be confirmed is left out. No live provider has been called from this build: all of
// them are implemented from documentation and tested against a local mock only.
import type { ProviderKind } from '@muxai/contracts';

export interface ProviderFacts {
  label: string;
  /**
   * live_unverified: adapter exists, never run against the real service. demo: local fixture.
   * planned: no adapter in this build. by_profile: every fact is in a supplier profile, with its
   * own sources; not offered as an ordinary provider.
   */
  status: 'live_unverified' | 'demo' | 'planned' | 'by_profile';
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
const CHECKED_PHASE3 = '2026-12-24';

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
      'https://aistudio.google.com/docs/speech-generation?generate-content=true',
      'https://docs.cloud.google.com/gemini/platform/models/text-to-speech/migration-guide',
    ],
    checkedOn: CHECKED,
    notes: [
      'Uses generateContent, which Google lists as legacy but supported.',
      'Models before Gemini 3 reject reasoning_effort; add it to omitParameters for their routes.',
      'Speech works with the 3.8 text-to-speech models, which answer with a WAV file. Images, transcription and video are not connected.',
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    status: 'live_unverified',
    baseUrl: 'https://api.deepseek.com',
    options: {
      omitParameters: ['seed', 'parallel_tool_calls', 'frequency_penalty', 'presence_penalty'],
      jsonSchema: false,
      maxStopSequences: 16,
      toolChoice: 'not_forced',
    },
    sources: [
      'https://api-docs.deepseek.com/',
      'https://api-docs.deepseek.com/api/create-chat-completion',
    ],
    checkedOn: CHECKED,
    notes: [
      'Documents JSON mode, but no JSON schema output: requests with a schema are refused.',
      'In thinking mode, the default, a required or named tool_choice is answered with 400, so such requests are refused unsent.',
    ],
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
    options: { includeUsage: false, omitParameters: ['seed'], jsonSchema: false },
    sources: ['https://docs.mistral.ai/api/endpoint/chat'],
    checkedOn: CHECKED,
    notes: [
      'The wire format of JSON schema output could not be confirmed, so requests with a schema are refused. Set the option jsonSchema to true once it is tested.',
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
  azure_openai: {
    label: 'Azure OpenAI',
    status: 'live_unverified',
    baseUrl: null,
    options: { maxTokensParam: 'max_completion_tokens' },
    sources: [
      'https://learn.microsoft.com/en-us/rest/api/microsoft-foundry/azureopenai/chat?view=rest-microsoft-foundry-v1',
      'https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle',
      'https://learn.microsoft.com/en-us/azure/foundry/reference/rest/open-ai-models-list-models',
    ],
    checkedOn: CHECKED,
    notes: [
      'The address contains your resource name: https://YOUR-RESOURCE-NAME.openai.azure.com/openai/v1. The upstream model of a route is the deployment name.',
      'Uses the v1 API, which needs no api-version. Images and audio are not connected.',
      'Reasoning models may reject temperature and top_p; add them to omitParameters for their routes.',
    ],
  },
  bedrock: {
    label: 'Amazon Bedrock',
    status: 'live_unverified',
    baseUrl: null,
    options: {},
    sources: [
      'https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html',
      'https://docs.aws.amazon.com/bedrock/latest/userguide/tool-use-client-side.html',
      'https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html',
      'https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html',
      'https://docs.aws.amazon.com/general/latest/gr/bedrock.html',
      'https://smithy.io/2.0/aws/amazon-eventstream.html',
    ],
    checkedOn: CHECKED,
    notes: [
      'The address contains the region: https://bedrock-runtime.REGION.amazonaws.com. For any other address set the option region.',
      'The credentials need permission for bedrock:InvokeModelWithResponseStream; the health check also needs bedrock:ListAsyncInvokes, or set healthCheck to false.',
      'Some Llama, Mistral and Writer models do not take tools while streaming, which is how MuxAI calls them: disable tools on their routes.',
      'Models that reject temperature or top_p need them in omitParameters.',
    ],
  },
  vertex: {
    label: 'Google Vertex AI',
    status: 'live_unverified',
    baseUrl: 'https://aiplatform.googleapis.com/v1',
    options: {},
    sources: [
      'https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1/projects.locations.publishers.models/streamGenerateContent',
      'https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1/GenerateContentResponse',
      'https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1/GenerationConfig',
      'https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures',
      'https://developers.google.com/identity/protocols/oauth2/service-account',
    ],
    checkedOn: CHECKED,
    notes: [
      'Google now calls this product Gemini Enterprise Agent Platform. Gemini models of the publisher google only.',
      'Needs the JSON key of a service account. The project comes from that key and the location from the address (global by default); the options project and location override them.',
      'Tokens are requested from oauth2.googleapis.com; the token address inside the key file is not used.',
      'The health check needs the permission aiplatform.endpoints.list, or set healthCheck to false.',
    ],
  },
  zai: {
    label: 'Z.ai (GLM)',
    status: 'live_unverified',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    options: {
      // Usage comes in the last chunk without being asked for.
      includeUsage: false,
      jsonSchema: false,
      toolChoice: 'auto_only',
      maxStopSequences: 1,
      healthCheck: false,
      omitParameters: ['seed', 'frequency_penalty', 'presence_penalty', 'parallel_tool_calls'],
    },
    sources: [
      'https://docs.z.ai/api-reference/introduction',
      'https://docs.z.ai/api-reference/llm/chat-completion',
      'https://docs.z.ai/api-reference/api-code',
      'https://docs.z.ai/guides/capabilities/streaming',
      'https://docs.z.ai/guides/capabilities/cache',
    ],
    checkedOn: CHECKED_PHASE3,
    notes: [
      'General API only. The GLM Coding Plan is a different product with its own address and is not routed.',
      'Usage bundles of the account are used before its balance, whatever connection asks: capacity bought as a bundle is registered under Admin > Supply instead.',
      'Documents JSON mode, but no JSON schema output, one stop sequence and no tool_choice besides auto: other requests are refused.',
      'temperature is documented from 0 to 1 only.',
      'No free call is documented, so there is no active health check; health comes from live traffic.',
    ],
  },
  moonshot: {
    label: 'Moonshot AI (Kimi)',
    status: 'live_unverified',
    baseUrl: 'https://api.moonshot.ai/v1',
    options: {
      maxTokensParam: 'max_completion_tokens',
      healthPath: '/models',
      omitParameters: [
        // Fixed on the K3 series: other values are errors.
        'temperature',
        'top_p',
        'presence_penalty',
        'frequency_penalty',
        // Not in the reference of the chat endpoint.
        'seed',
        'parallel_tool_calls',
      ],
    },
    sources: [
      'https://platform.kimi.ai/docs/api/chat.md',
      'https://platform.kimi.ai/docs/api/errors.md',
      'https://platform.kimi.ai/docs/api/models-overview.md',
      'https://platform.kimi.ai/docs/api/balance',
    ],
    checkedOn: CHECKED_PHASE3,
    notes: [
      'Kimi Platform API only. Kimi Code is a different product and is not routed.',
      'Keys of platform.kimi.com do not work here.',
      'Sampling parameters are fixed on the K3 models and are dropped.',
    ],
  },
  contracted_supplier: {
    label: 'Contracted capacity supplier (profile)',
    status: 'by_profile',
    baseUrl: null,
    options: {},
    sources: [],
    checkedOn: null,
    notes: [
      'Created through Admin > Supply only. The address and everything else come from the supplier profile of the connection.',
    ],
  },
  // Added by ASTRA with contracts 0.2.0; the adapter is NOVA's (packages/gateway/src/supply).
  synthetic_subscription: {
    label: 'Synthetic subscription supplier (local test fixture)',
    status: 'demo',
    baseUrl: 'http://127.0.0.1:4500',
    options: {},
    sources: [],
    checkedOn: null,
    notes: [
      'A local process that simulates fixed-price subscription capacity for tests and demo mode.',
      'It is not a real supplier and is not available in live mode.',
    ],
  },
};
