import { PROVIDER_KINDS } from '@muxai/contracts';
import type { ProviderKind, ProviderKindDto } from '@muxai/contracts';
import { PROVIDER_MATRIX } from '@muxai/gateway';

const AVAILABILITY = {
  live_unverified: 'available',
  demo: 'demo_only',
  planned: 'planned',
} as const;

type CredentialField = ProviderKindDto['credentialFields'][number];
const API_KEY: CredentialField[] = [{ name: 'apiKey', label: 'API key', required: true }];
const CREDENTIAL_FIELDS: Partial<Record<ProviderKind, CredentialField[]>> = {
  bedrock: [
    { name: 'accessKeyId', label: 'AWS access key ID', required: true },
    { name: 'secretAccessKey', label: 'AWS secret access key', required: true },
    { name: 'sessionToken', label: 'AWS session token (temporary keys)', required: false },
  ],
  vertex: [
    {
      name: 'serviceAccountJson',
      label: 'Service account key (JSON file content)',
      required: true,
    },
  ],
};

/** What this build can connect to. A kind without an adapter is listed as planned, never faked. */
export const PROVIDER_KIND_LIST: readonly ProviderKindDto[] = PROVIDER_KINDS.map((kind) => {
  const facts = PROVIDER_MATRIX[kind];
  return {
    kind,
    label: facts.label,
    availability: AVAILABILITY[facts.status],
    verification: facts.status === 'live_unverified' ? 'unverified' : 'not_applicable',
    defaultBaseUrl: facts.status === 'live_unverified' ? facts.baseUrl : null,
    sources: facts.sources,
    checkedOn: facts.checkedOn,
    notes: facts.notes,
    credentialFields:
      facts.status === 'live_unverified' ? (CREDENTIAL_FIELDS[kind] ?? API_KEY) : [],
  };
});

/** The kind's documented defaults, overridden by what the operator has set. */
export function effectiveOptions(
  kind: string,
  ...options: Record<string, unknown>[]
): Record<string, unknown> {
  const known = Object.hasOwn(PROVIDER_MATRIX, kind) ? PROVIDER_MATRIX[kind as ProviderKind] : null;
  return Object.assign({}, known?.options, ...options) as Record<string, unknown>;
}

export function hasRequiredCredentials(
  kind: string,
  options: Record<string, unknown>,
  credentials: Record<string, unknown> | null,
): boolean {
  if (kind === 'demo') return true;
  if (options.requiresApiKey === false && !(kind in CREDENTIAL_FIELDS)) return true;
  const fields = PROVIDER_KIND_LIST.find((entry) => entry.kind === kind)?.credentialFields ?? [];
  return fields.every((field) => !field.required || Boolean(credentials?.[field.name]));
}
