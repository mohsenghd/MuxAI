// (f) The routes that are open without a proof only for the word that stops something. Whatever is
// not exactly that word asks for the proof or is refused, and in both cases nothing has changed.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { CSRF_HEADER, SESSION_COOKIE } from '@muxai/contracts';
import { contracted, syntheticModel, type Contracted } from './contracted-world.ts';
import { FactoredOperator, fingerprint } from './second-factor.ts';
import { World, type Customer } from './world.ts';

let w: World;
let operator: FactoredOperator;
let customer: Customer;
let own: Contracted;
let modelId: string;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
  modelId = await syntheticModel(w);
  own = await contracted(w, { customers: [customer], modelId, bundle: 5_000 });
  // Stopped in every way there is: what starts it again has to ask.
  const off = async (method: 'POST' | 'PUT' | 'PATCH', path: string, body: object) =>
    expect((await w.raw(method, path, body)).statusCode, path).toBeLessThan(300);
  await off('POST', `/accounts/${own.accountId}/routing`, { enabled: false });
  await off('PUT', `/pools/${own.poolId}/members/${own.accountId}`, { enabled: false });
  await off('PATCH', `/pools/${own.poolId}`, { status: 'PAUSED' });
  await off('POST', `/connections/${own.connectionId}/enabled`, { enabled: false });
});
beforeEach(async () => {
  w.t.clock.reset();
  operator = await FactoredOperator.create(w.t);
  operator.outlive();
});
afterAll(async () => {
  try {
    expect(await w.differences()).toEqual([]);
  } finally {
    await w?.stop();
  }
});

type Shape = { method: 'POST' | 'PUT' | 'PATCH'; path: string; start: string; stop: string };
const shapes = (): Shape[] => {
  const model = (enabled: string) =>
    `{"models":[{"modelId":"${modelId}","upstreamModel":"synthetic-bundle-chat","enabled":${enabled}}]}`;
  const { accountId, connectionId, poolId } = own;
  return [
    ['POST', `/connections/${connectionId}/enabled`, '{"enabled":true}', '{"enabled":false}'],
    ['PUT', `/connections/${connectionId}/models`, model('true'), model('false')],
    [
      'PATCH',
      `/connections/${connectionId}`,
      '{"commercialMode":"HYBRID"}',
      `{"name":"Another name ${connectionId}"}`,
    ],
    ['POST', `/accounts/${accountId}/routing`, '{"enabled":true}', '{"enabled":false}'],
    ['POST', `/accounts/${accountId}/transition`, '{"to":"ACTIVE"}', '{"to":"SUSPENDED"}'],
    ['PUT', `/pools/${poolId}/members/${accountId}`, '{"enabled":true}', '{"enabled":false}'],
    ['PATCH', `/pools/${poolId}`, '{"status":"ACTIVE"}', '{"status":"PAUSED"}'],
    [
      'POST',
      '/accounts/bulk',
      `{"action":"enable_routing","accountIds":["${accountId}"]}`,
      `{"action":"disable_routing","accountIds":["${accountId}"]}`,
    ],
  ].map(([method, path, start, stop]) => ({
    method: method as 'POST',
    path: `/api/admin/supply${path}`,
    start: start!,
    stop: stop!,
  }));
};

const send = (
  { method, path }: Pick<Shape, 'method' | 'path'>,
  payload: string | Buffer,
  headers: Record<string, string> = {},
) =>
  w.t.app.inject({
    method,
    url: path,
    headers: {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE}=${operator.session.token}`,
      origin: w.t.env.WEB_ORIGIN,
      [CSRF_HEADER]: operator.session.me.csrfToken,
      ...headers,
    },
    payload,
  });

/** One body inside the other, in every way that a second reader could understand differently. */
const variants = (start: string, stop: string): string[] => {
  const inner = (body: string) => body.slice(1, -1);
  return [
    start,
    `{${inner(stop)},${inner(start)}}`,
    `{${inner(start)},${inner(stop)}}`,
    `[${stop}]`,
    `[${start}]`,
    `{"0":${stop},${inner(start)}}`,
    `{"__proto__":${stop},${inner(start)}}`,
    `{"__proto__":${start}}`,
    `{"constructor":{"prototype":${start}}}`,
    `{"body":${start}}`,
    stop.replace(/:(false|"\w[\w ]*")/, ':[$1]'),
    stop.replace(/:(false|"\w[\w ]*")/, ':{"value":$1}'),
    stop.replace(/:(false|"\w[\w ]*")/, ':null'),
    stop.replace(':false', ':"false"'),
    stop.replace(':false', ':0'),
    'null',
    '[]',
    '{}',
    'false',
    'true',
    '0',
    '"false"',
    '',
    ' ',
  ];
};

/** Everybody reads it as the stopping body (of a key given twice the last counts), or as no change. */
function harmless({ method, stop }: Shape, body: string): boolean {
  let read: string;
  try {
    read = JSON.stringify(JSON.parse(body));
  } catch {
    return false;
  }
  return read === stop || (method === 'PATCH' && read === '{}');
}

it('no body that is not exactly the stopping one changes anything without a proof', async () => {
  const before = await fingerprint(w.t);
  const wrong: string[] = [];
  let tried = 0;
  for (const shape of shapes()) {
    expect((await send(shape, shape.start)).body, shape.path).toContain('SECOND_FACTOR_STEP_UP');
    for (const body of variants(shape.start, shape.stop)) {
      if (harmless(shape, body)) continue;
      const res = await send(shape, body);
      tried += 1;
      if (res.statusCode < 400 || res.statusCode >= 500)
        wrong.push(`${shape.method} ${shape.path} ${body}: ${res.statusCode}`);
    }
  }
  expect(tried).toBeGreaterThan(150);
  const after = await fingerprint(w.t);
  const changed = Object.keys(after).filter((table) => after[table] !== before[table]);
  expect({ wrong, changed }).toEqual({ wrong: [], changed: [] });
}, 120_000);

it('another content type, spelling of the path or method does not go round the question', async () => {
  const before = await fingerprint(w.t);
  const wrong: string[] = [];
  for (const shape of shapes()) {
    const { start, path, method } = shape;
    const params = new URLSearchParams(
      Object.entries(JSON.parse(start) as object).map(([k, v]): [string, string] => [k, String(v)]),
    ).toString();
    const attempts: [string, Promise<{ statusCode: number }>][] = [
      ['form', send(shape, params, { 'content-type': 'application/x-www-form-urlencoded' })],
      ['text', send(shape, start, { 'content-type': 'text/plain' })],
      ['charset', send(shape, start, { 'content-type': 'application/json; charset=utf-16le' })],
      ['suffix', send(shape, start, { 'content-type': 'application/merge-patch+json' })],
      ['none', send(shape, start, { 'content-type': '' })],
      ['bom', send(shape, Buffer.from(`\ufeff${start}`))],
      ['slash', send({ method, path: `${path}/` }, start)],
      ['double slash', send({ method, path: path.replace('/supply/', '//supply/') }, start)],
      ['case', send({ method, path: path.replace('/admin/', '/ADMIN/') }, start)],
      ['encoded', send({ method, path: path.replace('/supply/', '/%73upply/') }, start)],
      ['dots', send({ method, path: path.replace('/supply/', '/x/../supply/') }, start)],
      ['query', send({ method, path: `${path}?enabled=false&status=PAUSED` }, start)],
      ['override', send(shape, start, { 'x-http-method-override': 'GET' })],
    ];
    for (const [name, attempt] of attempts) {
      const { statusCode } = await attempt;
      if (statusCode < 400) wrong.push(`${name} ${method} ${path}: ${statusCode}`);
    }
  }
  const after = await fingerprint(w.t);
  const changed = Object.keys(after).filter((table) => after[table] !== before[table]);
  expect({ wrong, changed }).toEqual({ wrong: [], changed: [] });
}, 120_000);

it('an import asks unless it is exactly a dry run, and a dry run writes nothing', async () => {
  const csv = `displayName,agreementId,providerId,supplyType,supplierAccountReference\\nImported,${own.agreementId},${own.connectionId},SUBSCRIPTION_CAPACITY,ref-1`;
  const path = '/api/admin/supply/accounts/import';
  const before = await fingerprint(w.t);
  const statuses: Record<string, number> = {};
  for (const dryRun of [
    'false',
    '"true"',
    '1',
    'null',
    '[true]',
    '{"a":true}',
    'true,"dryRun":false',
  ])
    statuses[dryRun] = (
      await send({ method: 'POST', path }, `{"csv":"${csv}","dryRun":${dryRun}}`)
    ).statusCode;
  expect(
    Object.values(statuses).every((code) => code === 403),
    JSON.stringify(statuses),
  ).toBe(true);
  const dry = await send({ method: 'POST', path }, `{"csv":"${csv}","dryRun":true}`);
  expect(dry.statusCode, dry.body).toBe(200);
  expect(await fingerprint(w.t)).toEqual(before);
});

it('and the stopping words themselves work at once', async () => {
  for (const shape of shapes().filter(({ path }) => !path.endsWith('/transition'))) {
    const res = await send(shape, shape.stop);
    // Stopped already is an answer about the account; asking for a proof is not.
    if (res.statusCode >= 300) expect(res.body, shape.path).toContain('ALREADY_DISABLED');
  }
  const held = await send(
    shapes().find(({ path }) => path.endsWith('/transition'))!,
    '{"to":"SUSPENDED","reason":"stop"}',
  );
  expect(held.statusCode, held.body).toBeLessThan(300);
});
