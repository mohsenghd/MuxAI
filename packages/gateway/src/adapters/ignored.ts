// Optional request parameters that a provider does not take. They are dropped and reported to the
// caller in a header instead of failing the request.
import type { CanonicalChatRequest, ProviderKind } from '@muxai/contracts';
import { wireOptions } from '../supply/contracted/wire.ts';
import { findProfile, profileRefOf } from '../supply/profiles/index.ts';

type Reader = readonly [string, (req: CanonicalChatRequest) => unknown];

export const OPENAI_OPTIONAL_PARAMETERS: readonly Reader[] = [
  ['seed', (req) => req.seed],
  ['frequency_penalty', (req) => req.frequencyPenalty],
  ['presence_penalty', (req) => req.presencePenalty],
  // Only meaningful, and only accepted, together with tools.
  ['parallel_tool_calls', (req) => (req.tools ? req.parallelToolCalls : undefined)],
  ['reasoning_effort', (req) => req.reasoningEffort],
];
export const SAMPLING_PARAMETERS: readonly Reader[] = [
  ['temperature', (req) => req.temperature],
  ['top_p', (req) => req.topP],
];

export function omittedParameters(options: Record<string, unknown>): Set<unknown> {
  return new Set(
    Array.isArray(options.omitParameters) ? (options.omitParameters as unknown[]) : [],
  );
}

/** Version 2026-10-21 of the Claude API answers sampling parameters with an error. */
export const ANTHROPIC_VERSION = '2026-10-21';
export const ANTHROPIC_SAMPLING_VERSION = '2023-06-01';
export const anthropicVersion = (options: Record<string, unknown>): string =>
  options.anthropicVersion === ANTHROPIC_SAMPLING_VERSION
    ? ANTHROPIC_SAMPLING_VERSION
    : ANTHROPIC_VERSION;

export const ANTHROPIC_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const GEMINI_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

/** The stored options of such a connection only name its profile. */
function ofProfile(options: Record<string, unknown>): Record<string, unknown> {
  const ref = profileRefOf(options);
  const profile = ref && findProfile(ref, 'demo');
  return profile ? wireOptions(profile) : {};
}

function dropped(
  req: CanonicalChatRequest,
  kind: ProviderKind,
  options: Record<string, unknown>,
): Set<unknown> {
  const names = omittedParameters(kind === 'contracted_supplier' ? ofProfile(options) : options);
  const add = (...more: string[]): void => more.forEach((name) => names.add(name));
  switch (kind) {
    case 'demo':
      add(...OPENAI_OPTIONAL_PARAMETERS.map(([name]) => name));
      break;
    case 'anthropic':
      add('seed', 'frequency_penalty', 'presence_penalty');
      if (anthropicVersion(options) === ANTHROPIC_VERSION) add('temperature', 'top_p');
      if (!ANTHROPIC_EFFORTS.has(req.reasoningEffort ?? '')) add('reasoning_effort');
      break;
    case 'bedrock':
      add('seed', 'frequency_penalty', 'presence_penalty', 'parallel_tool_calls');
      // Converse documents the same levels as the Claude API.
      if (!ANTHROPIC_EFFORTS.has(req.reasoningEffort ?? '')) add('reasoning_effort');
      break;
    case 'gemini':
    case 'vertex':
      add('parallel_tool_calls');
      if (!GEMINI_THINKING_LEVELS.has(req.reasoningEffort ?? '')) add('reasoning_effort');
      break;
    default:
  }
  return names;
}

/** Optional parameters of this request that the route serving it does not forward. */
export function ignoredByRoute(
  req: CanonicalChatRequest,
  route: { providerKind: ProviderKind; options: Record<string, unknown> },
): string[] {
  const names = dropped(req, route.providerKind, route.options);
  return [...SAMPLING_PARAMETERS, ...OPENAI_OPTIONAL_PARAMETERS]
    .filter(([name, read]) => read(req) !== undefined && names.has(name))
    .map(([name]) => name);
}

/** Whether an adapter should send this parameter. */
export function forwards(
  req: CanonicalChatRequest,
  route: { providerKind: ProviderKind; options: Record<string, unknown> },
  name: string,
): boolean {
  return !dropped(req, route.providerKind, route.options).has(name);
}
