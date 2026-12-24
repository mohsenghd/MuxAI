// Whether a connection may be called at all: its profile, its product and its address. One pure
// function for routing, the simulator and the connection check.
import type { AgreementView, SupplierProfile } from '@muxai/contracts';
import { isLoopbackUrl } from '../../destination.ts';
import type { GatewayMode } from '../../destination.ts';
import { allowsBaseUrl, findProfile, profileRefOf } from '../profiles/index.ts';

export interface SupplierConnection {
  /** `null` = this build, or this mode, does not know the profile. */
  profile: SupplierProfile | null;
  region: string | null;
  baseUrl: string;
  mode: GatewayMode;
}

export function connectionOf(
  provider: { baseUrl: string; options: Readonly<Record<string, unknown>> },
  mode: GatewayMode,
): SupplierConnection {
  const ref = profileRefOf(provider.options);
  return {
    profile: ref && findProfile(ref, mode),
    region: ref?.region ?? null,
    baseUrl: provider.baseUrl,
    mode,
  };
}

/** Demo mode can hold a connection to a real seller, but nothing is ever sent to it. */
export function staysUncalled({ mode, baseUrl }: { mode: GatewayMode; baseUrl: string }): boolean {
  return mode === 'demo' && !isLoopbackUrl(baseUrl);
}

/**
 * A seller's address that is not public must be on the approved agreement (D-P3-12). The status is
 * asked here as well, because a connection check runs outside the agreement gate.
 */
export function connectionRefused(
  { profile, region, baseUrl }: Omit<SupplierConnection, 'mode'>,
  agreement: Pick<AgreementView, 'status' | 'approvedOrigins'> | null,
): boolean {
  if (!profile || profile.commercialUse === 'INTERACTIVE_ONLY') return true;
  if (!allowsBaseUrl(profile, region, baseUrl)) return true;
  if (profile.regions.length > 0) return false;
  return !(
    agreement?.status === 'APPROVED' &&
    // Exactly the origin: what stands below it is the profile's fixed path.
    (agreement.approvedOrigins ?? []).includes(baseUrl)
  );
}
