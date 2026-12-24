// What a refused key may mean, and which keys a commercial connection refuses unsent.
// Nothing here tries another address or moves anything: it only says what to check.
import type { ConnectionCheckStatus, SupplierProfile } from '@muxai/contracts';

export interface KeyDiagnosis {
  status: Extract<
    ConnectionCheckStatus,
    'INVALID_SECRET' | 'INVALID_SECRET_OR_REGION' | 'PRODUCT_NOT_PERMITTED'
  >;
  /** Fixed text of this file: never the seller's words and never a part of the key. */
  detail: string;
}

/** A 401: where the profile's own rules say keys are bound to a region or platform, say so. */
export function diagnoseRefusedKey(profile: SupplierProfile): KeyDiagnosis {
  const bound = profile.errors.rules.some((rule) => rule.check === 'INVALID_SECRET_OR_REGION');
  return bound
    ? {
        status: 'INVALID_SECRET_OR_REGION',
        detail:
          'The seller refused the key. Keys work only where they were created: check that the key belongs to the region or platform of this connection.',
      }
    : { status: 'INVALID_SECRET', detail: 'The seller refused the key.' };
}

/**
 * To be asked before any network call, with the profile of the connection: a prefix rule belongs to
 * a seller, not to a model family. `null` = the prefix says nothing.
 */
export function refusedInteractiveKey(
  profile: SupplierProfile,
  apiKey: string,
): KeyDiagnosis | null {
  const refused = profile.refusedKeyPrefixes?.some(({ prefix }) =>
    apiKey.trim().startsWith(prefix),
  );
  return refused
    ? {
        status: 'PRODUCT_NOT_PERMITTED',
        detail:
          'This key belongs to a plan that its seller limits to interactive use. It cannot serve a backend; nothing was sent.',
      }
    : null;
}
