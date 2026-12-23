import type { CanonicalChatRequest, ModelCapabilities } from '@muxai/contracts';

export type CapabilityName = keyof ModelCapabilities;

/** Capabilities a chat request needs from the model and from every route that serves it. */
export function requiredCapabilities(req: CanonicalChatRequest): CapabilityName[] {
  const required: CapabilityName[] = [];
  if (req.stream) required.push('streaming');
  const usesTools =
    (req.tools?.length ?? 0) > 0 ||
    req.messages.some(
      (m) =>
        typeof m.content !== 'string' &&
        m.content.some((p) => p.type === 'tool_call' || p.type === 'tool_result'),
    );
  if (usesTools) required.push('tools');
  if (req.responseFormat && req.responseFormat.type !== 'text') required.push('structuredOutput');
  if (
    req.messages.some(
      (m) => typeof m.content !== 'string' && m.content.some((p) => p.type === 'image'),
    )
  ) {
    required.push('vision');
  }
  return required;
}

export function missingCapability(
  capabilities: ModelCapabilities,
  required: readonly CapabilityName[],
): CapabilityName | null {
  return required.find((name) => !capabilities[name]) ?? null;
}
