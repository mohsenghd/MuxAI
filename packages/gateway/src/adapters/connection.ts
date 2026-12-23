// The only way out to a supplier. The address that was checked is the address that is connected to:
// the check runs inside the name lookup of every new connection, so an answer that changes after
// the configuration, or after the check before the request, is refused (DNS rebinding). The URL
// keeps the host name, which TLS uses for SNI and to verify the certificate. A connection that is
// reused stays with the address it was checked for. Redirects are not followed, and environment
// proxies are not used: they would connect somewhere else.
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch, FormData as UndiciFormData } from 'undici';
import type { RequestInit as UndiciRequestInit } from 'undici';
import { allowedAddresses, DestinationError, resolveHost } from '../destination.ts';
import type { GatewayMode, HostLookup } from '../destination.ts';

/** `lookup` of a socket: resolves and checks, for every connection that is opened. */
export function checkedLookup(mode: GatewayMode, resolve: HostLookup): LookupFunction {
  return (hostname, options, callback) => {
    const wanted = options.family === 4 || options.family === 'IPv4' ? 4 : 6;
    const any = !options.family;
    allowedAddresses(hostname, mode, resolve).then(
      (all) => {
        const usable = all
          .map((address) => ({ address, family: isIP(address) }))
          .filter(({ family }) => family !== 0 && (any || family === wanted));
        const [first] = usable;
        if (!first) callback(new DestinationError('upstream host has no usable address'), '');
        else if (options.all) callback(null, usable);
        else callback(null, first.address, first.family);
      },
      (error: unknown) => callback(error as NodeJS.ErrnoException, ''),
    );
  };
}

const agents = new WeakMap<HostLookup, Map<GatewayMode, Agent>>();

/** Connections are shared by all adapters with the same rules. */
function agentFor(mode: GatewayMode, lookup: HostLookup): Agent {
  const byMode = agents.get(lookup) ?? new Map<GatewayMode, Agent>();
  agents.set(lookup, byMode);
  let agent = byMode.get(mode);
  if (!agent) {
    agent = new Agent({ allowH2: false, connect: { lookup: checkedLookup(mode, lookup) } });
    byMode.set(mode, agent);
  }
  return agent;
}

export async function upstreamFetch(
  url: string,
  init: RequestInit,
  { mode, lookup = resolveHost }: { mode: GatewayMode; lookup?: HostLookup | undefined },
): Promise<Response> {
  const request = {
    ...init,
    ...(init.body instanceof FormData ? { body: ownForm(init.body) } : {}),
    redirect: 'manual',
    dispatcher: agentFor(mode, lookup),
  } as unknown as UndiciRequestInit;
  return (await undiciFetch(url, request)) as unknown as Response;
}

/** undici only knows forms of its own class; the runtime's would be sent as text. */
function ownForm(form: FormData): UndiciFormData {
  const own = new UndiciFormData();
  for (const [name, value] of form) {
    if (typeof value === 'string') own.append(name, value);
    else own.append(name, value, value.name);
  }
  return own;
}
