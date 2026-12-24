// The catalogue of supplier profiles for the console. What a seller does not document is listed as
// missing; nothing is filled in.
import { Injectable } from '@nestjs/common';
import type {
  ProfileMissingFact,
  ProviderKind,
  ReasonCode,
  SupplierFamily,
  SupplierProfile,
  SupplierProfileDto,
} from '@muxai/contracts';
import { hostLabelsOf } from '@muxai/gateway';
import { ConnectionLookup, onAgreement } from './connection-facts.ts';

/** Metered use belongs to the ordinary providers, never to a capacity connection. */
export const METERED_KINDS: Record<SupplierFamily, ProviderKind> = {
  glm: 'zai',
  deepseek: 'deepseek',
  qwen: 'qwen',
  kimi: 'moonshot',
  other: 'openai_compatible',
};

/** Why no connection can be made with it. */
export function connectRefusal(profile: SupplierProfile): ReasonCode | null {
  const { commercialUse, commercialModes, family } = profile;
  if (commercialUse === 'INTERACTIVE_ONLY')
    return { code: 'PROFILE_NOT_CONNECTABLE', params: { commercialUse } };
  return commercialModes.some((mode) => mode !== 'METERED')
    ? null
    : { code: 'METERED_BELONGS_TO_PROVIDERS', params: { providerKind: METERED_KINDS[family] } };
}

@Injectable()
export class ProfilesService {
  constructor(private readonly lookup: ConnectionLookup) {}

  /** The newest version of each. */
  list(): SupplierProfileDto[] {
    return this.lookup
      .profiles()
      .filter(({ id, version }) => this.lookup.latestVersion(id) === version)
      .map(toDto);
  }
}

function missingOf(profile: SupplierProfile): ProfileMissingFact[] {
  const facts: [boolean, ProfileMissingFact][] = [
    [!profile.connectionCheck?.free, 'NO_FREE_CONNECTION_CHECK'],
    [profile.balance === null, 'NO_BALANCE_REPORT'],
    [profile.quota === null, 'NO_QUOTA_REPORT'],
    [profile.identity === null, 'NO_ACCOUNT_IDENTITY'],
    [profile.reset === null, 'NO_RESET_RULE'],
    [profile.overage === 'UNKNOWN', 'OVERAGE_NOT_DOCUMENTED'],
    [
      profile.overage !== 'HARD_STOP' && !profile.supplierHardStopAvailable,
      'NO_SUPPLIER_HARD_STOP',
    ],
    [onAgreement(profile), 'NO_PUBLIC_ADDRESS'],
    [profile.models.length === 0, 'NO_MODEL_LIST'],
  ];
  return facts.filter(([missing]) => missing).map(([, fact]) => fact);
}

function toDto(profile: SupplierProfile): SupplierProfileDto {
  return {
    id: profile.id,
    version: profile.version,
    family: profile.family,
    channel: profile.channel,
    seller: profile.seller,
    product: profile.product,
    label: { ...profile.label },
    commercialUse: profile.commercialUse,
    notConnectable: connectRefusal(profile),
    modes: profile.commercialModes.map((mode) =>
      mode === 'METERED'
        ? { mode, section: 'PROVIDERS', providerKind: METERED_KINDS[profile.family] }
        : { mode, section: 'SUPPLY', providerKind: null },
    ),
    overage: profile.overage,
    supplierHardStopAvailable: profile.supplierHardStopAvailable,
    credentialKinds: [...profile.credentialKinds],
    regions: profile.regions.map(({ id, label, baseUrls }) => ({
      id,
      label,
      addresses: baseUrls.map((address) => ({ address, hostLabels: hostLabelsOf(address) })),
    })),
    addressSource: onAgreement(profile) ? 'AGREEMENT' : 'PROFILE',
    models: profile.models.map(({ notes, ...model }) => ({ ...model, notes: notes ?? null })),
    usageReporting: { inResponse: profile.usage.inResponse, inStream: profile.usage.inStream },
    chargeUnits: [...profile.chargeUnits],
    reset: profile.reset && { ...profile.reset },
    keysShareAccountQuota: profile.keysShareAccountQuota,
    missing: missingOf(profile),
    requires: [...profile.requires],
    sources: profile.sources.map((source) => ({ ...source })),
    notes: [...profile.notes],
  };
}
