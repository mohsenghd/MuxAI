import { PROVIDER_KINDS } from '@muxai/contracts';
import type { ProviderKind, ProviderKindDto } from '@muxai/contracts';

const LABELS: Record<ProviderKind, string> = {
  demo: 'Local demo provider',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  deepseek: 'DeepSeek',
  xai: 'xAI',
  mistral: 'Mistral AI',
  qwen: 'Qwen',
  openrouter: 'OpenRouter',
  azure_openai: 'Azure OpenAI',
  bedrock: 'Amazon Bedrock',
  vertex: 'Google Vertex AI',
  openai_compatible: 'OpenAI-compatible server',
};

/** What this build can connect to. A kind without an adapter is listed as planned, never faked. */
export const PROVIDER_KIND_LIST: readonly ProviderKindDto[] = PROVIDER_KINDS.map((kind) => ({
  kind,
  label: LABELS[kind],
  availability:
    kind === 'openai_compatible' ? 'available' : kind === 'demo' ? 'demo_only' : 'planned',
  credentialFields:
    kind === 'openai_compatible' ? [{ name: 'apiKey', label: 'API key', required: true }] : [],
}));

export function hasRequiredCredentials(
  kind: string,
  options: Record<string, unknown>,
  credentials: Record<string, unknown> | null,
): boolean {
  if (kind === 'demo' || options.requiresApiKey === false) return true;
  const fields = PROVIDER_KIND_LIST.find((entry) => entry.kind === kind)?.credentialFields ?? [];
  return fields.every((field) => !field.required || Boolean(credentials?.[field.name]));
}
