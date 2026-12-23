// Where a connection really goes. Name resolution is a stub and every listener is on loopback:
// nothing leaves this machine.
import { createSign, generateKeyPairSync } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { Agent, fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { UpstreamContext } from '@muxai/contracts';
import { checkedLookup } from '../src/adapters/connection.ts';
import { checkHealth, classify, openCall } from '../src/adapters/http.ts';
import {
  createOpenAiCompatibleAdapter,
  createSyntheticSubscriptionAdapter,
  UpstreamError,
} from '../src/index.ts';
import type { GatewayMode, HostLookup } from '../src/index.ts';
import { drain, request } from './helpers.ts';

const HOST = 'supplier.test';
const PUBLIC = '8.8.8.8'; // never connected to: every live test ends in a refusal before that

/** A stub resolver: one answer per question, the last one stays. */
function answers(...list: string[][]): HostLookup & { asked: string[] } {
  const asked: string[] = [];
  const lookup = async (host: string) => {
    asked.push(host);
    return list[Math.min(asked.length, list.length) - 1] ?? [];
  };
  return Object.assign(lookup, { asked });
}

// ---------- A certificate made for this run ----------

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const size =
    body.length < 128
      ? Buffer.from([body.length])
      : body.length < 256
        ? Buffer.from([0x81, body.length])
        : Buffer.from([0x82, body.length >> 8, body.length & 255]);
  return Buffer.concat([Buffer.from([tag]), size, body]);
};
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));

function certificateFor(host: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = seq(oid('2a8648ce3d040302')); // ecdsa-with-SHA256
  const name = seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(host)))));
  const time = (days: number) =>
    der(
      0x18,
      Buffer.from(
        `${new Date(Date.now() + days * 86_400_000).toISOString().replace(/[-:T]|\..*/g, '')}Z`,
      ),
    );
  const altName = seq(oid('551d11'), der(0x04, seq(der(0x82, Buffer.from(host)))));
  const isCa = seq(oid('551d13'), der(0x04, seq(der(0x01, Buffer.from([0xff])))));
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    algorithm,
    name,
    seq(time(-1), time(1)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(altName, isCa)),
  );
  const signature = createSign('sha256').update(body).sign(privateKey);
  const bytes = seq(body, algorithm, der(0x03, Buffer.from([0]), signature)).toString('base64');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${bytes.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}

const own = certificateFor(HOST);
const trusted = getCACertificates('default');
let connections = 0;
const names: unknown[] = [];
let respond: (res: import('node:http').ServerResponse) => void;
const server = createServer({ key: own.key, cert: own.cert }, (req, res) => {
  names.push((req.socket as import('node:tls').TLSSocket).servername, req.headers.host);
  respond(res);
});
server.on('connection', () => (connections += 1));
let port: number;

beforeAll(async () => {
  setDefaultCACertificates([...trusted, own.cert]);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  ({ port } = server.address() as AddressInfo);
});
afterEach(() => {
  connections = 0;
  names.length = 0;
  respond = (res) => res.end('{}');
  server.closeAllConnections();
});
respond = (res) => res.end('{}');
afterAll(async () => {
  setDefaultCACertificates(trusted);
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
});

const target = (host = HOST): UpstreamContext => ({
  requestId: 'req',
  providerId: 'p',
  routeId: 'r',
  baseUrl: `https://${host}:${port}/v1`,
  upstreamModel: 'm',
  credentials: { apiKey: 'secret' },
  options: {},
  timeoutMs: 5_000,
});
async function get(
  mode: GatewayMode,
  lookup: HostLookup,
  context = target(),
): Promise<Response | UpstreamError> {
  const call = openCall(context, { mode, lookup });
  try {
    return await call.send('/models', { headers: { authorization: 'Bearer secret' } });
  } catch (error) {
    return classify(error, call);
  }
}
const REFUSED = {
  code: 'upstream_error',
  reachedProvider: false,
  detail: 'network error: DESTINATION_REFUSED',
};

describe('DNS rebinding', () => {
  it('refuses a host that is public when it is checked and private when it is connected', async () => {
    const lookup = answers([PUBLIC], ['127.0.0.1']);
    expect(await get('live', lookup)).toMatchObject(REFUSED);
    expect(lookup.asked).toEqual([HOST, HOST]);
    expect(connections).toBe(0);
  });

  it('refuses it when only one of several addresses is private', async () => {
    expect(await get('live', answers([PUBLIC], [PUBLIC, '127.0.0.1']))).toMatchObject(REFUSED);
    expect(connections).toBe(0);
  });

  it('is refused by provider adapters, their health check and any supply adapter', async () => {
    const lookup = () => answers([PUBLIC], ['127.0.0.1']);
    const adapter = () =>
      createOpenAiCompatibleAdapter({ mode: 'live', kind: 'openai_compatible', lookup: lookup() });
    const [event] = await drain(adapter().chat(request(), target()));
    expect(event).toMatchObject({ type: 'error', error: REFUSED });
    expect(await adapter().healthCheck(target())).toMatchObject({
      ok: false,
      detail: REFUSED.detail,
    });
    // What a supply adapter's connection check and quota report are made of.
    const config = { mode: 'live', lookup: lookup() } as const;
    expect(await checkHealth(target(), config, '/account', () => ({}))).toMatchObject({
      ok: false,
      detail: REFUSED.detail,
    });
    expect(connections).toBe(0);
  });
});

describe('the pinned connection', () => {
  it('goes to the address of the lookup, with the host name for TLS and HTTP', async () => {
    // No resolver knows this name: only the stub can have led here.
    const response = await get('demo', answers(['127.0.0.1']));
    expect(response).toMatchObject({ status: 200 });
    expect(names).toEqual([HOST, `${HOST}:${port}`]);
  });

  it('is refused when the certificate is for another host', async () => {
    const failure = await get('demo', answers(['127.0.0.1']), target('other.test'));
    expect(failure).toMatchObject({ detail: 'network error: ERR_TLS_CERT_ALTNAME_INVALID' });
    expect(names).toEqual([]);
  });

  it('resolves again for every new connection and not for a reused one', async () => {
    const lookup = answers(['127.0.0.1']);
    const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
    for (let i = 0; i < 2; i += 1) {
      await ((await get('demo', lookup)) as Response).text();
      await settled();
    }
    expect(connections).toBe(1);
    expect(lookup.asked).toHaveLength(1);
    server.closeAllConnections();
    await settled();
    await ((await get('demo', lookup)) as Response).text();
    expect(connections).toBe(2);
    expect(lookup.asked).toHaveLength(2);
  });

  it('does not follow a redirect to a private address', async () => {
    let reached = 0;
    const inside = createHttpServer((_req, res) => {
      reached += 1;
      res.end();
    });
    await new Promise<void>((resolve) => inside.listen(0, '127.0.0.1', resolve));
    const { port: to } = inside.address() as AddressInfo;
    respond = (res) => res.writeHead(302, { location: `http://127.0.0.1:${to}/` }).end();
    expect(await get('demo', answers(['127.0.0.1']))).toMatchObject({ detail: 'HTTP 302' });
    expect(reached).toBe(0);
    await new Promise((resolve) => inside.close(resolve));
  });
});

describe('the lookup of a socket', () => {
  const ask = (mode: GatewayMode, list: string[], options: object) =>
    new Promise((resolve) =>
      checkedLookup(mode, answers(list))(HOST, options, (error, address, family) =>
        resolve(error ? { code: error.code } : { address, family }),
      ),
    );

  it('hands on exactly the addresses that were checked', async () => {
    const both = [PUBLIC, '2606:4700::1111'];
    expect(await ask('live', both, { all: true })).toMatchObject({
      address: [
        { address: PUBLIC, family: 4 },
        { address: '2606:4700::1111', family: 6 },
      ],
    });
    expect(await ask('live', both, { family: 6 })).toEqual({
      address: '2606:4700::1111',
      family: 6,
    });
    for (const list of [[], ['10.0.0.1'], [PUBLIC, '::1'], ['::ffff:127.0.0.1']])
      expect(await ask('live', list, { all: true })).toEqual({ code: 'DESTINATION_REFUSED' });
    expect(await ask('demo', [], {})).toEqual({ code: 'DESTINATION_REFUSED' });
  });

  it('keeps the synthetic supplier out of live mode', () => {
    expect(() => createSyntheticSubscriptionAdapter({ mode: 'live' })).toThrow('demo mode only');
  });
});

it("tells the client's own limit for silence from a supplier that hangs up", async () => {
  const server = createHttpServer((req, res) => {
    res.write('data: {}\n\n');
    if (req.url === '/cut') setTimeout(() => res.destroy(), 20);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const dispatcher = new Agent({ bodyTimeout: 50 });
  const failureOf = async (path: string) => {
    const response = await undiciFetch(`http://127.0.0.1:${port}${path}`, { dispatcher });
    const error = await response.text().catch((cause: unknown) => cause);
    const send = () => Promise.reject(new Error('not used'));
    return classify(error, { deadline: new AbortController().signal, secrets: [], send });
  };
  try {
    expect(await failureOf('/silent')).toMatchObject({
      detail: 'network error: UND_ERR_BODY_TIMEOUT',
      stoppedByUs: true,
    });
    expect(await failureOf('/cut')).toMatchObject({
      detail: 'network error: UND_ERR_SOCKET',
      stoppedByUs: false,
    });
  } finally {
    await dispatcher.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
