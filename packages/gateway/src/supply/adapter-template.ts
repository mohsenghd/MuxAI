// Starting point for the adapter of a real capacity supplier. Nothing registers this file.
//
// An adapter can be written only from the supplier's own documentation of a programmatic interface,
// and used only under an agreement that allows it. Never build one on a web portal, a browser
// session, a password, or by presenting MuxAI as one of the supplier's own applications.
//
// What the supplier's specification has to answer:
//   1. Base URL and API version, and the address of the document each fact comes from.
//   2. Credential: API key, OAuth client, service account or another documented token; its header;
//      whether it belongs to one account or to the whole agreement.
//   3. Request and response format, streaming, and where usage is reported.
//   4. Error answers for: wrong credential, expired term, policy restriction, unknown model,
//      exhausted quota (whose quota, until when), too many parallel requests.
//   5. Whether there is a free call that proves the connection, and a usage or quota report.
//
// To fill it in: copy the file, add a ProviderKind (contracts, ASTRA) and the provider matrix entry
// with its sources, implement the functions, set each capability flag to what the documents say,
// register the adapter in `adapters.provider.ts`, and add a contract test from the documented
// samples. Until it has served a request with real credentials its status is
// "Implemented but unverified".
import type {
  ProviderKind,
  SupplyAdapterCapabilities,
  SupplySourceAdapter,
} from '@muxai/contracts';
import { UpstreamError } from '../errors.ts';
import { classifyByStatus } from './supply-adapter.ts';

/** False until the supplier documents it; the platform then treats it as missing, never as zero. */
const CAPABILITIES: SupplyAdapterCapabilities = {
  quotaReport: false,
  accountInfo: false,
  usageInResponse: false,
  nonBillableHealthCheck: false,
};

const missing = (what: string): UpstreamError =>
  new UpstreamError('provider_not_configured', 'The provider for this model is not configured.', {
    reachedProvider: false,
    affectsHealth: false,
    detail: `not specified by the supplier: ${what}`,
  });

export function createSupplyAdapterTemplate(kind: ProviderKind): SupplySourceAdapter {
  return {
    kind,
    capabilities: () => CAPABILITIES,
    chat: async function* () {
      yield { type: 'error', error: missing('chat request format') };
    },
    // Without a documented free call, health comes from customer traffic only.
    healthCheck: async () => ({ ok: false, latencyMs: 0, detail: 'no free health check' }),
    validateConnection: async () => ({ ok: false, detail: 'no free connection check' }),
    // Leave `quotaSnapshot` out while `quotaReport` is false.
    // Replace with the supplier's own error codes; the status alone is the fallback.
    classifyFailure: classifyByStatus,
  };
}
