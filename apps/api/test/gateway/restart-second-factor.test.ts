// D36: what an operator stopped or withdrew comes back only with a recent proof of the second
// factor, and so does another live routing policy. Stopping works at once.
import './harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  createUser,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';
import { FactoredOperator, fingerprint } from '../supply/adversarial/second-factor.ts';

type Request = [method: 'POST' | 'PATCH', path: string, body?: object];

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp({ env: { OPERATOR_SECOND_FACTOR: 'optional' } });
});
beforeEach(() => {
  t.clock.reset();
  t.env.OPERATOR_SECOND_FACTOR = 'optional';
});
afterAll(() => t.app.close());

const send = async (session: SessionClient, [method, path, body]: Request) => {
  const res = await session.request(method, `/api/admin${path}`, body);
  const { data, error } = res.json<{ data?: { id: string }; error?: { code: string } }>();
  return { status: res.statusCode, id: data?.id ?? '', code: error?.code };
};
const works = async (session: SessionClient, requests: Request[]) => {
  for (const request of requests)
    expect(await send(session, request), JSON.stringify(request)).toMatchObject({
      status: expect.toBeOneOf([200, 201]),
    });
};
const refused = async (session: SessionClient, requests: Request[], code: string) => {
  const before = await fingerprint(t);
  for (const request of requests)
    expect(await send(session, request), JSON.stringify(request)).toMatchObject({
      status: 403,
      code,
    });
  expect(await fingerprint(t)).toEqual(before);
};

/** A provider, a model and a route that are switched off, and a draft for the model. */
async function stopped(session: SessionClient) {
  const id = randomUUID();
  // The kind works without a key when told so: switching it on needs nothing else.
  const provider = await t.db.gatewayProvider.create({
    data: {
      kind: 'openai_compatible',
      name: id,
      baseUrl: 'https://api.example.com/v1',
      options: { requiresApiKey: false },
    },
  });
  const model = await t.db.aiModel.create({
    data: { id: `m-${id}`, displayName: 'M', kind: 'CHAT', capabilities: {}, enabled: false },
  });
  const route = await t.db.providerRoute.create({
    data: { modelId: model.id, providerId: provider.id, upstreamModel: 'x', enabled: false },
  });
  await t.db.routeCostVersion.create({
    data: {
      routeId: route.id,
      input: 1n,
      cachedInput: 1n,
      cacheWrite: 1n,
      output: 1n,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    },
  });
  const draft = await send(session, [
    'POST',
    '/supply/routing/policies',
    { scope: 'MODEL', scopeId: model.id, strategy: 'SUBSCRIPTION_PREFERRED' },
  ]);
  expect(draft.id).not.toBe('');
  const now = t.clock.now();
  const incident = await t.db.supplyIncident.create({
    data: {
      accountId: id,
      modelId: model.id,
      failureClass: 'UNSUPPORTED_MODEL',
      code: 'unsupported_model',
      detail: 'test',
      openedAt: now,
      lastSeenAt: now,
      openKey: id,
    },
  });
  const paths = {
    provider: `/providers/${provider.id}`,
    model: `/models/${model.id}`,
    route: `/routes/${route.id}`,
  };
  const policy = `/supply/routing/policies/${draft.id}`;
  const all = Object.values(paths);
  const guarded: Request[] = [
    ...all.map((path): Request => ['PATCH', path, { enabled: true }]),
    ['PATCH', paths.provider, { supplyType: 'WHOLESALE_METERED' }],
    ['PATCH', paths.provider, { supplyAgreementId: null }],
    ['PATCH', paths.provider, { baseUrl: 'https://api.example.com/v2' }],
    ['PATCH', paths.provider, { options: { requiresApiKey: false } }],
    ['PATCH', paths.route, { options: { project: 'another-project' } }],
    ['POST', `${policy}/activate`],
    ['POST', `/supply/incidents/${incident.id}/resolve`, { resolution: 'looked at it' }],
  ];
  const odd: Request[] = [
    ...all.flatMap((path) =>
      ['true', 'false', 1, 0, null, [], [false], {}].map((enabled): Request => [
        'PATCH',
        path,
        { enabled },
      ]),
    ),
    ...[paths.provider, paths.route].flatMap((path) =>
      [null, {}, [], 'x'].map((options): Request => ['PATCH', path, { enabled: false, options }]),
    ),
    ['PATCH', paths.provider, { enabled: false, supplyType: null }],
    ['PATCH', paths.provider, { enabled: false, supplyAgreementId: [] }],
  ];
  // Drafts and what reaches neither money nor capacity stay open, like the switch-off.
  const open: Request[] = [
    ['PATCH', paths.provider, { name: `renamed ${id}` }],
    ['PATCH', paths.model, { displayName: 'N' }],
    ['PATCH', paths.route, { priority: 5 }],
    ['PATCH', policy, { note: 'edited' }],
    ['POST', `/supply/incidents/${incident.id}/acknowledge`],
  ];
  const stop = all.map((path): Request => ['PATCH', path, { enabled: false }]);
  const states = async () => [
    (await t.db.gatewayProvider.findUniqueOrThrow({ where: { id: provider.id } })).enabled,
    (await t.db.aiModel.findUniqueOrThrow({ where: { id: model.id } })).enabled,
    (await t.db.providerRoute.findUniqueOrThrow({ where: { id: route.id } })).enabled,
  ];
  const status = async () =>
    (await t.db.supplyRoutingPolicy.findUniqueOrThrow({ where: { id: draft.id } })).status;
  const incidentStatus = async () =>
    (await t.db.supplyIncident.findUniqueOrThrow({ where: { id: incident.id } })).status;
  return { guarded, odd, open, stop, states, status, incidentStatus };
}

it('asks for a recent proof before anything starts again, and never before it stops', async () => {
  const operator = await FactoredOperator.create(t);
  const { session } = operator;
  const { guarded, odd, open, stop, states, status, incidentStatus } = await stopped(session);
  operator.outlive();
  await refused(session, [...guarded, ...odd], 'SECOND_FACTOR_STEP_UP');
  await works(session, open);

  expect((await operator.verify(operator.nextCode())).statusCode).toBe(200);
  await works(session, guarded);
  expect(await states()).toEqual([true, true, true]);
  expect(await status()).toBe('ACTIVE');
  expect(await incidentStatus()).toBe('RESOLVED');

  operator.outlive();
  await works(session, stop);
  expect(await states()).toEqual([false, false, false]);
});

it('refuses an operator without the second factor that operators must have', async () => {
  const session = await login(t, await createUser(t, { isPlatformOperator: true }));
  const { guarded, open, stop, states, status, incidentStatus } = await stopped(session);
  await works(session, guarded.slice(0, 3));
  t.env.OPERATOR_SECOND_FACTOR = 'required';
  await refused(session, guarded, 'SECOND_FACTOR_ENROLMENT_REQUIRED');
  await works(session, [...open, ...stop]);
  expect(await states()).toEqual([false, false, false]);
  expect(await status()).toBe('DRAFT');
  expect(await incidentStatus()).toBe('ACKNOWLEDGED');
});
