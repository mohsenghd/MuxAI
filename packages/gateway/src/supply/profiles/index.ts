// The allowlist of supplier profiles. Owner: NOVA (registry owner). Scaffold by ASTRA.
// A profile exists only as a file in this directory, reviewed like any other code. A changed fact
// gets a new version; the old one stays, because connections keep the version they were approved
// with.
import { isIP } from 'node:net';
import {
  BALANCE_PARSERS,
  ERROR_PARSERS,
  IDENTITY_PARSERS,
  QUOTA_PARSERS,
  USAGE_PARSERS,
} from '@muxai/contracts';
import type { ProfileRef, SupplierProfile } from '@muxai/contracts';
import type { GatewayMode } from '../../destination.ts';
import { CONTRACTED_FIXTURE_PROFILES } from './contracted-fixture.ts';
import { DEEPSEEK_PROFILES } from './deepseek.ts';
import { GLM_PROFILES } from './glm.ts';
import { KIMI_PROFILES } from './kimi.ts';
import { NEGOTIATED_CHAT } from './negotiated.ts';
import { QWEN_PROFILES } from './qwen.ts';

/** What this mode knows. A fixture profile does not exist in live mode, whatever a row says. */
export function supplierProfiles(mode: GatewayMode): readonly SupplierProfile[] {
  const profiles = [
    ...GLM_PROFILES,
    ...DEEPSEEK_PROFILES,
    ...QWEN_PROFILES,
    ...KIMI_PROFILES,
    NEGOTIATED_CHAT,
  ];
  return mode === 'live'
    ? profiles.filter(({ channel }) => channel !== 'SYNTHETIC')
    : [...profiles, ...CONTRACTED_FIXTURE_PROFILES];
}

/** `null` = this build does not know that profile in that version. */
export function findProfile(
  ref: Pick<ProfileRef, 'profileId' | 'profileVersion'>,
  mode: GatewayMode,
): SupplierProfile | null {
  return (
    supplierProfiles(mode).find(
      ({ id, version }) => id === ref.profileId && version === ref.profileVersion,
    ) ?? null
  );
}

/** The reference a contracted connection keeps in its provider's options. */
export function profileRefOf(options: Readonly<Record<string, unknown>>): ProfileRef | null {
  const { profileId, profileVersion, region } = options;
  if (typeof profileId !== 'string' || typeof profileVersion !== 'number') return null;
  if (region !== null && region !== undefined && typeof region !== 'string') return null;
  return { profileId, profileVersion, region: region ?? null };
}

// ---------- Base address ----------

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9]*)\}/g;
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DNS_LABEL = new RegExp(`^${LABEL}$`);

export type ResolvedBaseUrl =
  | { ok: true; baseUrl: string }
  | {
      ok: false;
      reason:
        | 'unknown_region'
        /** The seller gives the address per contract: it is on the approved agreement. */
        | 'address_on_agreement'
        | 'host_labels_do_not_match'
        | 'invalid_host_label'
        | 'fixture_not_local';
    };

/** Names of the `{name}` parts, for the form that asks for them. */
export const hostLabelsOf = (address: string): string[] => [
  ...new Set([...address.matchAll(PLACEHOLDER)].map((match) => match[1] as string)),
];

/**
 * The address of a region. With several, the one whose `{name}` parts are exactly the labels given.
 * `fixtureOrigin` is where the local fixture really listens; it counts for SYNTHETIC only.
 */
export function resolveBaseUrl(
  profile: SupplierProfile,
  regionId: string | null,
  hostLabels: Readonly<Record<string, string>> = {},
  fixtureOrigin?: string,
): ResolvedBaseUrl {
  if (profile.regions.length === 0) return { ok: false, reason: 'address_on_agreement' };
  const region = profile.regions.find(({ id }) => id === regionId);
  if (!region) return { ok: false, reason: 'unknown_region' };
  const given = Object.keys(hostLabels).sort().join();
  const template = region.baseUrls.find((address) => hostLabelsOf(address).sort().join() === given);
  if (template === undefined) return { ok: false, reason: 'host_labels_do_not_match' };
  if (!Object.values(hostLabels).every((label) => DNS_LABEL.test(label)))
    return { ok: false, reason: 'invalid_host_label' };
  const address = template.replaceAll(PLACEHOLDER, (_, name: string) => hostLabels[name] as string);
  // The seller's plan for people can be reached under a "label" of its commercial address.
  if (isPlanAddressFor(profile, address)) return { ok: false, reason: 'invalid_host_label' };
  if (profile.channel !== 'SYNTHETIC' || fixtureOrigin === undefined)
    return { ok: true, baseUrl: address };
  const origin = parsed(fixtureOrigin);
  if (!origin || !isLoopback(origin)) return { ok: false, reason: 'fixture_not_local' };
  return { ok: true, baseUrl: origin.origin + new URL(address).pathname };
}

/**
 * Whether a stored address belongs to the profile. The adapter asks before every call, so an
 * edited row cannot send a supplier's key elsewhere. For a profile without regions only the form is
 * checked here; that the address is on the approved agreement is the inventory's rule.
 */
export function allowsBaseUrl(
  profile: SupplierProfile,
  regionId: string | null,
  baseUrl: string,
): boolean {
  const address = baseUrl.replace(/\/+$/, '');
  const url = parsed(address);
  if (!url || url.username || url.password || url.search || url.hash) return false;
  if (isPlanAddressFor(profile, address)) return false;
  // This preset targets independent sellers only. Do not allow a typed-in origin to
  // silently turn an official product into a second capacity source.
  if (profile.id === NEGOTIATED_CHAT.id) {
    const host = url.hostname;
    return (
      regionId === null &&
      url.protocol === 'https:' &&
      url.origin === baseUrl &&
      host.length <= 253 &&
      host.includes('.') &&
      host.split('.').every((label) => DNS_LABEL.test(label)) &&
      !isIP(host) &&
      !/\.(localhost|local|internal)$/.test(host) &&
      !['open.bigmodel.cn', 'api.moonshot.cn'].includes(host) &&
      ![...GLM_PROFILES, ...DEEPSEEK_PROFILES, ...QWEN_PROFILES, ...KIMI_PROFILES].some((vendor) =>
        isAddressOfSeller(vendor.seller, baseUrl),
      )
    );
  }
  if (profile.regions.length === 0) return url.protocol === 'https:';
  const region = profile.regions.find(({ id }) => id === regionId);
  return (region?.baseUrls ?? []).some((template) => {
    // The fixture listens on any free port.
    if (profile.channel === 'SYNTHETIC')
      return isLoopback(url) && url.pathname === new URL(template).pathname;
    const pattern = template
      .replace(/\/+$/, '')
      .split(/\{[a-zA-Z][a-zA-Z0-9]*\}/)
      .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
      .join(LABEL);
    return new RegExp(`^${pattern}$`).test(address);
  });
}

// ---------- Addresses of plans for people ----------

/**
 * Whether an address belongs to a product that its seller limits to interactive use, whatever kind
 * of provider it is entered for. A host that only such products name is refused as a whole; where
 * the seller's API shares the host, everything from the product's path downwards is.
 */
export function isInteractivePlanAddress(address: string): boolean {
  const url = parsed(address);
  if (!url) return false;
  const host = hostOf(url);
  const path = comparablePath(url);
  const profiles = supplierProfiles('live');
  const named = (interactive: boolean): URL[] =>
    profiles
      .filter(({ commercialUse }) => (commercialUse === 'INTERACTIVE_ONLY') === interactive)
      .flatMap(({ regions }) => regions.flatMap(({ baseUrls }) => baseUrls))
      .filter((template) => hostLabelsOf(template).length === 0)
      .map((template) => new URL(template))
      .filter((other) => hostOf(other) === host);
  const plans = named(true);
  if (plans.length === 0) return false;
  return (
    named(false).length === 0 ||
    plans.some((plan) => `${path}/`.startsWith(`${comparablePath(plan)}/`))
  );
}

/** Whether an address is at a host that the registry names for any product of this seller. */
export function isAddressOfSeller(seller: string, address: string): boolean {
  const url = parsed(address);
  if (!url) return false;
  return supplierProfiles('live')
    .filter((profile) => profile.seller === seller)
    .flatMap(({ regions }) => regions.flatMap(({ baseUrls }) => baseUrls))
    .some((template) => {
      const host = template.replace(/^https:\/\//, '').replace(/\/.*$/, '');
      const pattern = host
        .split(/\{[a-zA-Z][a-zA-Z0-9]*\}/)
        .map((part) => part.replaceAll('.', String.raw`\.`))
        .join(LABEL);
      return new RegExp(`^${pattern}$`).test(hostOf(url));
    });
}

const isPlanAddressFor = ({ commercialUse }: SupplierProfile, address: string): boolean =>
  commercialUse !== 'INTERACTIVE_ONLY' && isInteractivePlanAddress(address);

/** The port and a final dot do not make it another server. */
const hostOf = ({ hostname }: URL): string => hostname.replace(/\.$/, '');

/** As a server may read it: escapes resolved, no empty parts, capitals ignored. */
function comparablePath({ pathname }: URL): string {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // Not a valid escape: compared as written.
  }
  return path
    .toLowerCase()
    .replaceAll(/\/{2,}/g, '/')
    .replace(/\/$/, '');
}

function parsed(address: string): URL | null {
  try {
    return new URL(address);
  } catch {
    return null;
  }
}

const isLoopback = ({ hostname }: URL): boolean =>
  ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);

// ---------- Rules every profile keeps ----------

/** What is wrong with a profile; empty = it may be in the registry. Checked for all by a test. */
export function validateProfile(profile: SupplierProfile): string[] {
  const problems: string[] = [];
  const demand = (fine: boolean, problem: string): void => {
    if (!fine) problems.push(problem);
  };
  const synthetic = profile.channel === 'SYNTHETIC';

  demand(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(profile.id), 'id');
  demand(Number.isSafeInteger(profile.version) && profile.version > 0, 'version');
  demand(
    new Set(profile.regions.map(({ id }) => id)).size === profile.regions.length,
    'region ids repeat',
  );
  demand(profile.regions.length > 0 || profile.channel === 'NEGOTIATED_CAPACITY', 'no region');
  for (const { id, baseUrls } of profile.regions) {
    demand(baseUrls.length > 0, `region ${id}: no address`);
    for (const address of baseUrls)
      demand(isSafeTemplate(address, synthetic), `region ${id}: address ${address}`);
  }
  demand(isFixedPath(profile.chatPath), 'chatPath');

  demand(USAGE_PARSERS.includes(profile.usage.parser), 'usage parser');
  demand(ERROR_PARSERS.includes(profile.errors.parser), 'error parser');
  for (const rule of profile.errors.rules)
    demand(rule.status !== undefined || rule.code !== undefined, 'error rule without a condition');
  const endpoints: [
    string,
    { method: string; path: string; parser: string } | null,
    readonly string[],
  ][] = [
    [
      'connectionCheck',
      profile.connectionCheck,
      [...BALANCE_PARSERS, ...QUOTA_PARSERS, ...IDENTITY_PARSERS],
    ],
    ['balance', profile.balance, BALANCE_PARSERS],
    ['quota', profile.quota, QUOTA_PARSERS],
    ['identity', profile.identity, IDENTITY_PARSERS],
  ];
  for (const [name, endpoint, parsers] of endpoints) {
    if (!endpoint) continue;
    demand(endpoint.method === 'GET' && isFixedPath(endpoint.path), `${name}: path`);
    demand(parsers.includes(endpoint.parser), `${name}: parser`);
  }

  // A negotiated profile without a public document describes our own rules for such sellers only.
  const documented =
    endpoints.some(([, endpoint]) => endpoint !== null) || profile.channel === 'OFFICIAL_API';
  demand(synthetic || !documented || profile.sources.length > 0, 'no source');
  for (const { url, checkedOn, covers } of profile.sources) {
    demand(synthetic || url.startsWith('https://'), `source ${url}`);
    demand(/^\d{4}-\d{2}-\d{2}$/.test(checkedOn), `source ${url}: date`);
    demand(covers.trim() !== '', `source ${url}: covers`);
  }
  demand(
    (profile.commercialUse === 'INTERACTIVE_ONLY') === (profile.commercialModes.length === 0),
    'commercial modes do not fit the permitted use',
  );
  return problems;
}

/** Fixed text below the base address: no template, query, fragment, escape or way upwards. */
const isFixedPath = (path: string): boolean =>
  /^(\/[a-zA-Z0-9._-]+)+$/.test(path) && !path.includes('..');

function isSafeTemplate(address: string, synthetic: boolean): boolean {
  const url = parsed(address.replaceAll(PLACEHOLDER, 'label'));
  if (!url) return false;
  const path = address.replace(/^[a-z]+:\/\/[^/]*/, '').replace(/\/+$/, '');
  return (
    url.protocol === (synthetic ? 'http:' : 'https:') &&
    synthetic === isLoopback(url) &&
    !/[@?#\\]/.test(address) &&
    // Also rules out a `{name}` part anywhere but in the host.
    (path === '' || isFixedPath(path))
  );
}
