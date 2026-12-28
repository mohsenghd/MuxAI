// What decides whether a connection may be called and may serve. The profile is code, the agreement
// and the mode are the inventory's, address and switch are on the provider row. The rules are pure:
// the services enforce them and `allowedActions` is derived from the same functions.
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import type {
  AccessMethod,
  AgreementStatus,
  CommercialMode,
  ProfileRef,
  ReasonCode,
  SupplierProfile,
} from '@muxai/contracts';
import { allowsBaseUrl, profileRefOf, supplierProfiles } from '@muxai/gateway';
import { ENV } from '../../../common/tokens.ts';
import type { Tx } from './support.ts';

export const CONTRACTED_KIND = 'contracted_supplier';

export interface ConnectionAgreement {
  status: AgreementStatus;
  approvedOrigins: string[];
  overflowCap: bigint | null;
}

export interface ConnectionFacts {
  id: string;
  agreementId: string;
  commercialMode: CommercialMode;
  accessMethod: AccessMethod;
  ref: ProfileRef | null;
  /** `null` = not in this build, or a fixture in live mode. */
  profile: SupplierProfile | null;
  /** `null` = none yet. */
  baseUrl: string | null;
  enabled: boolean;
  agreement: ConnectionAgreement;
  /** The provider row is there and its connection record is not. No route makes such a row. */
  unrecorded?: true;
}

/** Nothing is agreed: under the overage gate, and refused by `profileRefusal` before that. */
const NOT_RECORDED: Omit<ConnectionFacts, 'id' | 'ref' | 'profile' | 'baseUrl' | 'enabled'> = {
  unrecorded: true,
  agreementId: '',
  commercialMode: 'BUNDLE',
  accessMethod: 'PROGRAMMATIC_CREDENTIAL',
  agreement: { status: 'DRAFT', approvedOrigins: [], overflowCap: null },
};

interface ConnectionRow {
  id: string;
  baseUrl: string | null;
  options: Record<string, unknown>;
  enabled: boolean;
  /** `null` = no record. */
  agreementId: string | null;
  commercialMode: string | null;
  accessMethod: string | null;
}

type Reader = Pick<Tx, 'supplierAgreement' | '$queryRaw'>;

/** The profiles of this mode, and the connections that were made with them. */
@Injectable()
export class ConnectionLookup {
  constructor(@Inject(ENV) private readonly env: Env) {}

  /** Where the local fixture listens. A real seller is never there. */
  get fixtureOrigin(): string {
    return this.env.SYNTHETIC_SUPPLIER_URL;
  }

  profiles(): readonly SupplierProfile[] {
    return supplierProfiles(this.env.MUXAI_MODE);
  }

  profile(ref: Pick<ProfileRef, 'profileId' | 'profileVersion'> | null): SupplierProfile | null {
    return (
      this.profiles().find(
        ({ id, version }) => id === ref?.profileId && version === ref.profileVersion,
      ) ?? null
    );
  }

  latestVersion(profileId: string): number | null {
    const versions = this.profiles().filter(({ id }) => id === profileId);
    return versions.length === 0 ? null : Math.max(...versions.map(({ version }) => version));
  }

  /** Providers without a supplier profile are left out. One query after the other: see `findIn`. */
  async of(db: Reader, providerIds: readonly string[]): Promise<Map<string, ConnectionFacts>> {
    const found = new Map<string, ConnectionFacts>();
    if (providerIds.length === 0) return found;
    const ids = [...new Set(providerIds)];
    // A provider of this kind without its record is found, too: nobody knows what it was bought under.
    const rows = await db.$queryRaw<ConnectionRow[]>`
      SELECT p.id, p.base_url AS "baseUrl", p.options, p.enabled, c.agreement_id AS "agreementId",
             c.commercial_mode AS "commercialMode", c.access_method AS "accessMethod"
      FROM gateway_providers p LEFT JOIN supply_connections c ON c.provider_id = p.id
      WHERE p.id = ANY (${ids}) AND (p.kind = ${CONTRACTED_KIND} OR c.provider_id IS NOT NULL)`;
    if (rows.length === 0) return found;
    const agreements = await db.supplierAgreement.findMany({
      where: { id: { in: rows.flatMap((row) => row.agreementId ?? []) } },
      select: { id: true, status: true, approvedOrigins: true, overflowCap: true },
    });
    for (const { id, baseUrl, options, enabled, agreementId, ...row } of rows) {
      const ref = profileRefOf(options);
      const own = { id, ref, profile: this.profile(ref), baseUrl: baseUrl || null, enabled };
      const agreement = agreements.find((entry) => entry.id === agreementId);
      found.set(
        id,
        agreement
          ? {
              ...own,
              agreementId: agreement.id,
              commercialMode: row.commercialMode as CommercialMode,
              accessMethod: row.accessMethod as AccessMethod,
              agreement,
            }
          : { ...own, ...NOT_RECORDED },
      );
    }
    return found;
  }

  async one(db: Reader, providerId: string): Promise<ConnectionFacts | null> {
    return (await this.of(db, [providerId])).get(providerId) ?? null;
  }
}

/** The address comes from the agreement and not from the profile. */
export const onAgreement = (profile: SupplierProfile): boolean => profile.regions.length === 0;

/** Whether the stored address is one that the profile, or the agreement, names now. */
export function addressApproved({ profile, ref, baseUrl, agreement }: ConnectionFacts): boolean {
  if (!profile || !baseUrl || !allowsBaseUrl(profile, ref?.region ?? null, baseUrl)) return false;
  // Exactly the origin: what stands below it is the profile's fixed path.
  return !onAgreement(profile) || agreement.approvedOrigins.includes(baseUrl);
}

/** States that need no access: the account is still being set up, or it was stopped. */
export const WITHOUT_ACCESS: readonly string[] = [
  'PENDING_SETUP',
  'SUSPENDED',
  'DISABLED',
  'ARCHIVED',
];

export const isPending = (facts: ConnectionFacts | null): boolean =>
  facts?.accessMethod === 'PORTAL_LOGIN_ONLY';

/** The party that issued the accounts behind it. */
export const sellerOf = (facts: ConnectionFacts | null | undefined): string | null => {
  // Generic protocol labels are not seller identifiers. Keep the normal supplier ID
  // scope, plus a shared origin scope across duplicate records for that same supplier.
  if (facts?.profile?.id === 'contracted-chat-v1')
    return facts.baseUrl ? `origin:${facts.baseUrl}` : null;
  return facts?.profile?.seller ?? null;
};

function profileRefusal({ accessMethod, profile, unrecorded }: ConnectionFacts): ReasonCode | null {
  if (unrecorded) return { code: 'CONNECTION_NOT_RECORDED' };
  if (accessMethod === 'PORTAL_LOGIN_ONLY') return { code: 'PENDING_TECHNICAL_ACCESS' };
  if (!profile) return { code: 'PROFILE_UNKNOWN' };
  const { commercialUse } = profile;
  return commercialUse === 'INTERACTIVE_ONLY'
    ? { code: 'PROFILE_NOT_CONNECTABLE', params: { commercialUse } }
    : null;
}

/** Why no credential may be stored for it; `null` also for a provider without a profile. */
export const credentialRefusal = (facts: ConnectionFacts | null): ReasonCode | null =>
  facts && profileRefusal(facts);

/**
 * Why nothing is sent there at all, not even a free check. An address of a contract counts only
 * while that contract is approved.
 */
export function callRefusal(facts: ConnectionFacts | null): ReasonCode | null {
  if (!facts) return null;
  const refusal = profileRefusal(facts);
  if (refusal) return refusal;
  const { profile, baseUrl, agreement } = facts;
  if (!baseUrl) return { code: 'ADDRESS_MISSING' };
  if (!addressApproved(facts)) return { code: 'ADDRESS_NOT_APPROVED', params: { origin: baseUrl } };
  return profile && onAgreement(profile) ? approvalRefusal(agreement) : null;
}

/** Why its capacity may not be put into service, apart from the overage control of an account. */
export function serviceRefusal(facts: ConnectionFacts | null): ReasonCode | null {
  const refusal = callRefusal(facts);
  if (refusal || !facts) return refusal;
  if (facts.commercialMode !== 'HYBRID' || overflowCap(facts) !== null) return null;
  return approvalRefusal(facts.agreement) ?? { code: 'OVERFLOW_NOT_AUTHORIZED' };
}

export function enableRefusal(facts: ConnectionFacts, enabledModels: number): ReasonCode | null {
  if (facts.enabled) return { code: 'ALREADY_ENABLED' };
  return (
    serviceRefusal(facts) ??
    approvalRefusal(facts.agreement) ??
    (enabledModels === 0 ? { code: 'NO_ENABLED_MODEL' } : null)
  );
}

/** A usage bundle is bought again, never renewed. */
export const renewalRefusal = (
  facts: Pick<ConnectionFacts, 'commercialMode'> | null,
): ReasonCode | null =>
  facts?.commercialMode === 'BUNDLE' ? { code: 'BUNDLE_DOES_NOT_RENEW' } : null;

/** Those of the providers that are connections in the mode BUNDLE; without a list, all of them. */
export async function bundleProviders(
  db: Pick<Tx, 'supplyConnection'>,
  providerIds?: readonly string[],
): Promise<Set<string>> {
  const rows = await db.supplyConnection.findMany({
    where: {
      commercialMode: 'BUNDLE',
      ...(providerIds ? { providerId: { in: [...new Set(providerIds)] } } : {}),
    },
    select: { providerId: true },
  });
  return new Set(rows.map(({ providerId }) => providerId));
}

/**
 * Something has to assure that nothing is charged beyond the prepaid capacity: always, unless the
 * seller stops by itself or the metered overflow is authorized. The capacity engine selects the same
 * accounts (`underGate`, from `overageFacts`); a test holds the two together. For these the engine
 * owes an answer. The others are asked about too, see `gapsIn`.
 */
export function needsOverageControl(facts: ConnectionFacts | null): boolean {
  if (facts?.unrecorded) return true;
  if (!facts || facts.profile?.overage === 'HARD_STOP') return false;
  if (facts.commercialMode === 'HYBRID') return overflowCap(facts) === null;
  return facts.commercialMode !== 'METERED';
}

/** What is not approved authorizes nothing. */
const overflowCap = ({ agreement }: ConnectionFacts): bigint | null =>
  agreement.status === 'APPROVED' ? agreement.overflowCap : null;

const approvalRefusal = ({ status }: ConnectionAgreement): ReasonCode | null =>
  status === 'APPROVED' ? null : { code: 'AGREEMENT_NOT_APPROVED', params: { status } };
