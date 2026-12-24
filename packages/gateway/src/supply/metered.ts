// Metered (pay-as-you-go) use of vendors whose error answers mean more than their HTTP status: the
// same rules as their profiles, on the ordinary provider path.
import type { ProviderAdapter } from '@muxai/contracts';
import type { HttpAdapterConfig } from '../adapters/http.ts';
import { createOpenAiCompatibleAdapter } from '../adapters/openai-compatible.ts';
import { applyErrorRules } from './parsers/errors.ts';
import { ZAI_ERRORS } from './profiles/glm.ts';
import { MOONSHOT_ERRORS } from './profiles/kimi.ts';

export type MeteredVendorKind = 'zai' | 'moonshot';

/** An empty account answers 429 at both vendors: without the rules it would pass for a rate limit. */
export function createMeteredVendorAdapter(
  config: Pick<HttpAdapterConfig, 'mode' | 'lookup'> & { kind: MeteredVendorKind },
): ProviderAdapter {
  const errors = config.kind === 'zai' ? ZAI_ERRORS : MOONSHOT_ERRORS;
  return createOpenAiCompatibleAdapter({
    ...config,
    readError: (answer, error) => applyErrorRules(errors, answer, error),
  });
}
