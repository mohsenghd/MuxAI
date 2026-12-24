// Reads a metered provider's balance outside a customer request, through the same adapter and the
// same rules as supply. The call is made once.
import type { SupplierBalanceReport, SupplierProfile } from '@muxai/contracts';
import type { HttpAdapterConfig } from '../adapters/http.ts';
import { toUpstreamError } from '../errors.ts';
import { createContractedSupplierAdapter } from './contracted/adapter.ts';
import { staysUncalled } from './contracted/connection.ts';
import { allowsBaseUrl, supplierProfiles } from './profiles/index.ts';

type Transport = Pick<HttpAdapterConfig, 'mode' | 'lookup'>;

const TIMEOUT_MS = 15_000;
/** Ordinary provider kinds whose vendor documents a free balance call. */
const BALANCE_PROFILES: Readonly<Record<string, string>> = {
  deepseek: 'deepseek-api',
  moonshot: 'moonshot-api',
};

export type VendorBalance =
  | { ok: true; report: SupplierBalanceReport }
  | {
      ok: false;
      reason:
        | 'NOT_DOCUMENTED'
        | 'NOT_CONFIGURED'
        | 'ADDRESS_NOT_DOCUMENTED'
        | 'NOT_CALLED_IN_DEMO_MODE'
        | 'REFUSED_BY_SUPPLIER'
        | 'UNAVAILABLE'
        | 'UNREADABLE_ANSWER';
    };

/** Shown as reported: never converted, and never a quota. */
export async function readVendorBalance(
  provider: { kind: string; baseUrl: string; apiKey: string | null },
  config: Transport,
): Promise<VendorBalance> {
  const no = (reason: Extract<VendorBalance, { ok: false }>['reason']): VendorBalance => ({
    ok: false,
    reason,
  });
  const known = supplierProfiles(config.mode).find(
    ({ id }) => id === BALANCE_PROFILES[provider.kind],
  );
  if (!known?.balance?.free) return no('NOT_DOCUMENTED');
  if (!provider.apiKey) return no('NOT_CONFIGURED');
  const { baseUrl } = provider;
  if (staysUncalled({ mode: config.mode, baseUrl })) return no('NOT_CALLED_IN_DEMO_MODE');
  const documented = known.regions.find(({ id }) => allowsBaseUrl(known, id, baseUrl));
  // The key goes to an address of the vendor's documentation only; in demo mode to this computer.
  if (!documented && config.mode === 'live') return no('ADDRESS_NOT_DOCUMENTED');
  const profile: SupplierProfile = documented
    ? known
    : { ...known, regions: [{ id: 'local', label: 'local', baseUrls: [baseUrl] }] };
  const adapter = createContractedSupplierAdapter({ ...config, profiles: [profile] });
  try {
    const answer = await adapter.balanceSnapshot({
      providerId: 'balance',
      routeId: 'balance',
      baseUrl,
      upstreamModel: '',
      credentials: { apiKey: provider.apiKey },
      options: {
        profileId: profile.id,
        profileVersion: profile.version,
        region: documented?.id ?? 'local',
      },
      timeoutMs: TIMEOUT_MS,
      requestId: 'supplier-balance',
    });
    if (answer.supported) return { ok: true, report: answer.value };
    return no(answer.reason === 'balance_unavailable' ? 'UNAVAILABLE' : 'UNREADABLE_ANSWER');
  } catch (error) {
    const { answeredStatus, reachedProvider } = toUpstreamError(error);
    if (!reachedProvider) return no('NOT_CONFIGURED');
    const refused = answeredStatus !== null && answeredStatus >= 400 && answeredStatus < 500;
    return no(refused && answeredStatus !== 429 ? 'REFUSED_BY_SUPPLIER' : 'UNAVAILABLE');
  }
}
