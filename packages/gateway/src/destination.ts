// Upstream destination policy: operator-configured URLs only, HTTPS only (plain HTTP for
// loopback in demo mode), private and reserved ranges blocked in live mode.
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export type GatewayMode = 'demo' | 'live';
export type HostLookup = (hostname: string) => Promise<string[]>;

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}

// Only global unicast IPv6 (2000::/3) is allowed; transition ranges that embed IPv4 are not.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
] as const) {
  blockedV6.addSubnet(network, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) return !globalV6.check(address, 'ipv6') || blockedV6.check(address, 'ipv6');
  return true;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackUrl(value: string): boolean {
  return URL.canParse(value) && LOOPBACK_HOSTS.has(new URL(value).hostname);
}

/** Static checks. Returns the parsed URL or throws an Error with an operator-readable reason. */
export function parseUpstreamUrl(value: string, mode: GatewayMode): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('upstream URL is not valid');
  }
  if (url.username || url.password) throw new Error('upstream URL must not contain credentials');
  if (url.search || url.hash) throw new Error('upstream URL must not contain a query or fragment');
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol === 'http:') {
    if (mode !== 'demo' || !loopback) throw new Error('upstream URL must use HTTPS');
  } else if (url.protocol !== 'https:') {
    throw new Error('upstream URL must use HTTPS');
  }
  if (mode === 'live') {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (loopback || (isIP(host) !== 0 && isPrivateAddress(host))) {
      throw new Error('upstream URL points to a private address');
    }
  }
  return url;
}

/** The destination is refused; nothing was sent. The code marks the failure of a connection. */
export class DestinationError extends Error {
  readonly code = 'DESTINATION_REFUSED';
}

export const resolveHost: HostLookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true })).map((entry) => entry.address);

/** The addresses of a host name. In live mode every one of them must be public. */
export async function allowedAddresses(
  hostname: string,
  mode: GatewayMode,
  lookup: HostLookup,
): Promise<string[]> {
  const addresses = await lookup(hostname);
  if (mode === 'live' && (addresses.length === 0 || addresses.some(isPrivateAddress))) {
    throw new DestinationError('upstream host resolves to a private address');
  }
  return addresses;
}

/**
 * Check at configuration and before a request. It gives a clear answer early; what protects a
 * connection is the same check inside its own name lookup (`adapters/connection.ts`).
 */
export async function assertUpstreamAllowed(
  value: string,
  mode: GatewayMode,
  lookup: HostLookup = resolveHost,
): Promise<URL> {
  const url = parseUpstreamUrl(value, mode);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (mode === 'live' && isIP(host) === 0) await allowedAddresses(host, mode, lookup);
  return url;
}
