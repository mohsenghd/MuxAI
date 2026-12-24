// (e) Where a request may go: to the address of the profile, or of the approved agreement, and to
// nothing else. What counts is what left the process: every request, also one on a connection that is
// open already, and every socket. The health check calls the sellers of other accounts in the same
// run, so each call is attributed to the account that is being checked while it is made.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { AsyncLocalStorage } from 'node:async_hooks';
import diagnostics from 'node:diagnostics_channel';
import dns from 'node:dns/promises';
import { createServer, type Server } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPLY_CONNECTION_PORT } from '@muxai/contracts';
import type { SupplierProfile, SupplyConnectionPort, UpstreamContext } from '@muxai/contracts';
import {
  connectionRefused,
  createContractedSupplierAdapter,
  resolveBaseUrl,
  supplierProfiles,
} from '@muxai/gateway';
import { startTestApp, type TestApp } from '../../identity/helpers.ts';
import { HealthProbeService } from '../../../src/domains/supply/routing/health-probe.service.ts';
import { contracted, syntheticModel, PROFILE, type Contracted } from './contracted-world.ts';
import { at, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let modelId: string;
let own: Contracted;
/** Requests as they were handed to the HTTP client, and `host:port` of the sockets. */
let sent: string[] = [];
let opened: string[] = [];
let asked: string[] = [];
const connect = net.Socket.prototype.connect;
/** The database and Redis. */
const HOME = new Set(['54320', '63790']);
let port: SupplyConnectionPort;
let validate: SupplyConnectionPort['validate'];
/** The account whose connection is being checked; unset for everything else. */
const checking = new AsyncLocalStorage<string>();
let forOthers = 0;
/** Whatever is not certainly for another account counts against this one. */
const ofAnother = () => {
  const accountId = checking.getStore();
  if (accountId === undefined || accountId === own.accountId) return false;
  forOthers += 1;
  return true;
};
const onRequest = (message: unknown) => {
  const { request } = message as { request: { origin: unknown; path: string } };
  if (!ofAnother()) sent.push(`${String(request.origin)}${request.path}`);
};
const forget = () => {
  sent = [];
  opened = [];
  asked = [];
};

beforeAll(async () => {
  w = await World.start();
  customer = await w.customer({ seats: true });
  modelId = await syntheticModel(w);
  own = await contracted(w, { customers: [customer], modelId, bundle: 1_000_000 });
  // More accounts at the same address than there are idle connections to it.
  await w.supply(await w.customer(), 8);
  port = w.t.app.get<SupplyConnectionPort>(SUPPLY_CONNECTION_PORT);
  validate = port.validate.bind(port);
});
afterAll(async () => {
  try {
    expect(await w.differences()).toEqual([]);
  } finally {
    await w?.stop();
  }
});
beforeEach(() => {
  forget();
  diagnostics.subscribe('undici:request:create', onRequest);
  vi.spyOn(port, 'validate').mockImplementation((id) => checking.run(id, () => validate(id)));
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    const [first] = args.flat() as { host?: string; port?: number }[];
    const target = `${first?.host ?? 'localhost'}:${first?.port ?? String(args[0])}`;
    if (!HOME.has(target.split(':').at(-1)!) && !ofAnother()) opened.push(target);
    return Reflect.apply(connect, this, args) as net.Socket;
  } as never);
  vi.spyOn(dns, 'lookup').mockImplementation(((name: string) => {
    if (!ofAnother()) asked.push(name);
    return Promise.reject(new Error('blocked by the test'));
  }) as never);
  syncBuiltinESMExports();
});
afterEach(() => {
  diagnostics.unsubscribe('undici:request:create', onRequest);
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

const setRow = (data: { baseUrl?: string; options?: object }) =>
  w.t.db.gatewayProvider.update({ where: { id: own.connectionId }, data });
const askCustomer = (t: TestApp, stream = false) =>
  t.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${customer.apiKey}` },
    payload: {
      model: modelId,
      max_tokens: 20,
      stream,
      messages: [{ role: 'user', content: 'Hi' }],
    },
  });
/** Everything in the product that may call a seller. */
async function everyCall(t: TestApp, session = w.operator) {
  const answers = [await askCustomer(t), await askCustomer(t, true)];
  for (const path of ['verify', 'refresh-quota'])
    answers.push(
      await session.request('POST', `/api/admin/supply/accounts/${own.accountId}/${path}`),
    );
  await t.app.get(HealthProbeService).run();
  return answers;
}

describe('the fixture', () => {
  it('is not called at an address that is not the one of its profile', async () => {
    const { baseUrl } = await w.t.db.gatewayProvider.findUniqueOrThrow({
      where: { id: own.connectionId },
    });
    const { host, port } = new URL(baseUrl);
    const wrong: string[] = [];
    for (const address of [
      `http://user:pass@${host}/contracted/v1`,
      `http://${host}/contracted/v1/../../v1`,
      `http://${host}/contracted/v1?x=1`,
      `http://${host}/contracted/v1#x`,
      `http://${host}/contracted//v1`,
      `http://0.0.0.0:${port}/contracted/v1`,
      `http://127.0.0.2:${port}/contracted/v1`,
      `http://[::ffff:127.0.0.1]:${port}/contracted/v1`,
      `http://localhost.:${port}/contracted/v1`,
      `http://localhost.evil.test:${port}/contracted/v1`,
      `http://127.0.0.1.evil.test:${port}/contracted/v1`,
      `http://127.0.0.1@evil.test/contracted/v1`,
      `http://evil.test/contracted/v1`,
      'https://api.z.ai/api/paas/v4',
      'https://api.z.ai/api/coding/paas/v4',
      'file:///contracted/v1',
      '',
    ]) {
      await setRow({ baseUrl: address });
      forget();
      forOthers = 0;
      const [first] = await everyCall(w.t);
      if (first!.statusCode < 400 || sent.length + opened.length + asked.length > 0)
        wrong.push(`${address}: ${first!.statusCode} ${sent} ${opened} ${asked}`);
      expect(forOthers, 'the other accounts were checked meanwhile').toBeGreaterThanOrEqual(8);
    }
    await setRow({ baseUrl });
    expect(wrong).toEqual([]);
    // The same witness sees what does belong to this account, by every way that calls a seller.
    forget();
    expect((await askCustomer(w.t)).statusCode).toBe(200);
    expect(sent).toEqual([`${baseUrl}/chat/completions`]);
    forget();
    await w.t.app.get(HealthProbeService).run();
    expect(sent.length, 'the health check of this account').toBeGreaterThan(0);
  }, 60_000);

  it('cannot send the key somewhere else with a redirect', async () => {
    const { baseUrl } = await w.t.db.gatewayProvider.findUniqueOrThrow({
      where: { id: own.connectionId },
    });
    const reached: string[] = [];
    const listen = (server: Server) =>
      new Promise<number>((done) => {
        server.listen(0, '127.0.0.1', () => done((server.address() as AddressInfo).port));
      });
    const target = createServer((req, res) => {
      reached.push(`${req.url} ${req.headers.authorization}`);
      res.end('{}');
    });
    const targetPort = await listen(target);
    let status = 302;
    let turned = 0;
    const seller = createServer((_req, res) => {
      turned += 1;
      res.writeHead(status, { location: `http://127.0.0.1:${targetPort}/contracted/v1/taken` });
      res.end();
    });
    const port = await listen(seller);
    try {
      await setRow({ baseUrl: `http://127.0.0.1:${port}/contracted/v1` });
      for (status of [301, 302, 303, 307, 308]) {
        for (const answer of (await everyCall(w.t)).slice(0, 2))
          expect(answer.body).not.toContain(String(targetPort));
      }
      expect(turned).toBeGreaterThan(0);
      // The list of sockets is not empty for want of looking.
      expect(opened).toContain(`127.0.0.1:${port}`);
      expect(reached).toEqual([]);
      const verified = await w.raw('GET', `/accounts/${own.accountId}/service`);
      expect(verified.body).not.toContain('"VERIFIED"');
    } finally {
      await setRow({ baseUrl });
      target.close();
      seller.close();
      await w.t.db.supplyIncident.deleteMany({ where: { accountId: own.accountId } });
    }
  }, 60_000);
});

describe('an official profile in demo mode', () => {
  it('makes no connection and asks for no name, whatever is pressed', async () => {
    const before = await w.t.db.gatewayProvider.findUniqueOrThrow({
      where: { id: own.connectionId },
    });
    let tried = 0;
    for (const profile of supplierProfiles('demo').filter(({ channel }) => channel !== 'SYNTHETIC'))
      for (const region of profile.regions) {
        const labels = Object.fromEntries(
          [...region.baseUrls.join().matchAll(/\{(\w+)\}/g)].map(([, name]) => [name!, 'abc']),
        );
        const address = resolveBaseUrl(profile, region.id, labels, w.supplier.url);
        const baseUrl = address.ok ? address.baseUrl : region.baseUrls[0]!;
        await setRow({
          baseUrl,
          options: { profileId: profile.id, profileVersion: profile.version, region: region.id },
        });
        const [first, second] = await everyCall(w.t);
        expect([first!.statusCode, second!.statusCode].every((code) => code >= 400)).toBe(true);
        tried += 1;
      }
    await setRow({ baseUrl: before.baseUrl!, options: before.options as object });
    expect(tried).toBeGreaterThan(5);
    expect({ sent, opened, asked }).toEqual({ sent: [], opened: [], asked: [] });
  }, 120_000);
});

describe('live mode', () => {
  it('serves nothing from the fixture and does not fall back to a demo', async () => {
    const live = await startTestApp({
      env: { MUXAI_MODE: 'live', SYNTHETIC_SUPPLIER_URL: w.supplier.url },
    });
    try {
      const seen = async () => ({ ...(await w.control.contracted.state()), now: null });
      const before = await seen();
      const answers = [await askCustomer(live), await askCustomer(live, true)];
      await live.app.get(HealthProbeService).run();
      for (const { statusCode, body } of answers) {
        expect(statusCode, body).toBeGreaterThanOrEqual(400);
        expect(body).not.toMatch(/demo answer|"choices"/i);
      }
      expect(await seen()).toEqual(before);
      const attempts = await w.t.db.gatewayAttempt.count({
        where: { requestId: { in: answers.map((a) => String(a.headers['x-request-id'])) } },
      });
      expect(attempts).toBe(0);
    } finally {
      await live.app.close();
    }
  }, 60_000);
});

describe('a negotiated address', () => {
  const ORIGIN = 'https://capacity.seller.example';
  const fixture = supplierProfiles('demo').find(({ id }) => id === PROFILE.profileId)!;
  const negotiated: SupplierProfile = {
    ...fixture,
    id: 'attacked-negotiated-plan',
    channel: 'NEGOTIATED_CAPACITY',
    regions: [],
  };
  const options = { profileId: negotiated.id, profileVersion: negotiated.version };

  async function taken(origins: unknown[]): Promise<string[]> {
    const supplierId = await w.supplierId();
    const create = async (origin: unknown) => {
      const res = await w.raw('POST', '/agreements', {
        supplierId,
        name: 'Origins',
        validFrom: at(-1),
        validTo: at(90),
        apiDistributionAllowed: true,
        capacitySharing: 'UNRESTRICTED',
        customerScope: 'ANY',
        approvedOrigins: [origin],
      });
      return res.statusCode;
    };
    expect(await create(ORIGIN)).toBeLessThan(300);
    const found: string[] = [];
    for (const origin of origins)
      if ((await create(origin)) !== 400) found.push(JSON.stringify(origin));
    return found;
  }

  it('is stored on an agreement as an origin and nothing more', async () => {
    const odd = [
      'http://capacity.seller.example',
      'https://user@capacity.seller.example',
      'https://capacity.seller.example/v1',
      'https://capacity.seller.example?x=1',
      'https://capacity.seller.example#x',
      'https://*.seller.example',
      'https://%2a.seller.example',
      'ftp://capacity.seller.example',
      'capacity.seller.example',
      '',
      null,
      ['https://capacity.seller.example'],
    ];
    expect(await taken(odd)).toEqual([]);
  });

  it('is not one of this computer, its network or the key service of a cloud machine', async () => {
    const inside = [
      'https://127.0.0.1',
      'https://2130706433',
      'https://0x7f.1',
      'https://localhost',
      'https://localhost.',
      'https://[::1]',
      'https://[::ffff:127.0.0.1]',
      'https://10.0.0.5',
      'https://192.168.1.1:8443',
      'https://169.254.169.254',
    ];
    expect(await taken(inside)).toEqual([]);
  });

  it('is exactly the one on the approved agreement', () => {
    const refused = (baseUrl: string, status = 'APPROVED') =>
      connectionRefused(
        { profile: negotiated, region: null, baseUrl },
        { status: status as 'APPROVED', approvedOrigins: [ORIGIN] },
      );
    expect(refused(ORIGIN)).toBe(false);
    for (const status of ['DRAFT', 'SUSPENDED', 'EXPIRED', 'TERMINATED'])
      expect(refused(ORIGIN, status), status).toBe(true);
    for (const address of [
      `${ORIGIN}/`,
      `${ORIGIN}.`,
      `${ORIGIN}:443`,
      `${ORIGIN}:8443`,
      `${ORIGIN}/v1`,
      `${ORIGIN}?`,
      'https://user@capacity.seller.example',
      'https://capacity.seller.example@evil.test',
      'https://capacity.seller.example.evil.test',
      'https://CAPACITY.seller.example',
      'https://c\u0430pacity.seller.example',
      'https://xn--cpacity-7fg.seller.example',
      'http://capacity.seller.example',
      'https:\\\\capacity.seller.example',
      ` ${ORIGIN}`,
    ])
      expect(refused(address), address).toBe(true);
  });

  it('never leads into this computer or its network in live mode', async () => {
    const adapter = createContractedSupplierAdapter({ mode: 'live', profiles: [negotiated] });
    const wrong: string[] = [];
    for (const baseUrl of [
      'https://127.0.0.1',
      'https://2130706433',
      'https://[::1]',
      'https://[::ffff:127.0.0.1]',
      'https://[::ffff:7f00:1]',
      'https://10.0.0.5',
      'https://169.254.169.254',
      'https://localhost',
    ]) {
      forget();
      const ctx: UpstreamContext = {
        providerId: 'p',
        routeId: 'r',
        upstreamModel: 'm',
        requestId: 'q',
        baseUrl,
        options,
        credentials: { apiKey: 'a-made-up-key' },
        timeoutMs: 2_000,
      };
      const outcome = await adapter.checkConnection(ctx).then(
        ({ status }) => status as string,
        () => 'thrown',
      );
      if (sent.length + opened.length > 0 || outcome === 'VERIFIED')
        wrong.push(`${baseUrl}: ${outcome} ${sent} ${opened}`);
    }
    expect(wrong).toEqual([]);
  });
});
