// How the shared OpenAI-compatible transport speaks to the seller of a profile. Not in the
// profile and never set by an operator.
import type { ProviderKind, SupplierFamily, SupplierProfile } from '@muxai/contracts';
import { PROVIDER_MATRIX } from '../../provider-matrix.ts';
import { refusedInteractiveKey } from '../parsers/region.ts';
import { isAddressOfSeller, supplierProfiles } from '../profiles/index.ts';

/** The provider kind that is the same vendor's metered API: one set of documented parameters. */
const OFFICIAL_KIND: Partial<Record<SupplierFamily, ProviderKind>> = {
  glm: 'zai',
  deepseek: 'deepseek',
  qwen: 'qwen',
  kimi: 'moonshot',
};

/**
 * A key of a plan that the vendor limits to interactive use, entered for the vendor's metered API:
 * by the provider's kind, or by its address whatever the kind. Only documented prefixes count.
 */
export const isInteractivePlanKey = (
  { kind, baseUrl }: { kind: string; baseUrl: string },
  apiKey: string,
): boolean =>
  supplierProfiles('live').some(
    (profile) =>
      refusedInteractiveKey(profile, apiKey) !== null &&
      (OFFICIAL_KIND[profile.family] === kind || isAddressOfSeller(profile.seller, baseUrl)),
  );

/** A seller without a public reference gets only what every server of this protocol takes. */
const CAUTIOUS = {
  jsonSchema: false,
  omitParameters: [
    'seed',
    'frequency_penalty',
    'presence_penalty',
    'parallel_tool_calls',
    'reasoning_effort',
  ],
};

export function wireOptions(profile: SupplierProfile): Record<string, unknown> {
  const kind = profile.channel === 'OFFICIAL_API' ? OFFICIAL_KIND[profile.family] : undefined;
  return kind
    ? { ...PROVIDER_MATRIX[kind].options }
    : { ...CAUTIOUS, includeUsage: profile.usage.inStream };
}
