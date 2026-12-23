// Provider keys, purchases, balances and costs need a recent proof of the second factor once the
// operator has one, and nothing more before that.
import './harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createUser,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';
import { FactoredOperator } from '../supply/adversarial/second-factor.ts';

let t: TestApp;
let providerId: string;
let routeId: string;
beforeAll(async () => {
  t = await startTestApp();
  const id = randomUUID();
  ({ id: providerId } = await t.db.gatewayProvider.create({
    data: { kind: 'openai_compatible', name: id, baseUrl: 'https://api.example.com/v1' },
  }));
  const model = await t.db.aiModel.create({
    data: { id: `m-${id}`, displayName: 'M', kind: 'CHAT', capabilities: {} },
  });
  ({ id: routeId } = await t.db.providerRoute.create({
    data: { modelId: model.id, providerId, upstreamModel: 'x' },
  }));
});
afterAll(() => t.app.close());

type Request = [method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object];
const guarded = (): Request[] => [
  ['PUT', `/providers/${providerId}/credentials`, { credentials: { apiKey: 'test-value-1' } }],
  ['POST', `/providers/${providerId}/credit-purchases`, { amount: '10' }],
  ['POST', `/providers/${providerId}/confirmed-balances`, { amount: '5' }],
  [
    'POST',
    `/routes/${routeId}/costs`,
    { supplierPrices: { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' } },
  ],
  ['PATCH', `/providers/${providerId}`, { baseUrl: 'https://api.example.org/v1' }],
  ['DELETE', `/providers/${providerId}/credentials`],
];
const send = async (session: SessionClient, [method, path, body]: Request) => {
  const res = await session.request(method as 'POST', `/api/admin${path}`, body);
  return { status: res.statusCode, body: res.body };
};
const stored = async () => ({
  provider: await t.db.gatewayProvider.findUniqueOrThrow({ where: { id: providerId } }),
  entries: await t.db.providerCreditEntry.count({ where: { providerId } }),
  costs: await t.db.routeCostVersion.count({ where: { routeId } }),
});
const works = async (session: SessionClient, request: Request) => {
  const { status, body } = await send(session, request);
  expect(status, `${request[0]} ${request[1]}: ${body}`).toBeLessThan(300);
};

it('asks nothing of an operator without a second factor', async () => {
  const session = await login(t, await createUser(t, { isPlatformOperator: true }));
  for (const request of guarded()) await works(session, request);
  expect(await stored()).toMatchObject({ entries: 2, costs: 1 });
});

it('needs a recent proof once there is one, and writes nothing without it', async () => {
  const operator = await FactoredOperator.create(t);
  operator.outlive();
  const before = await stored();
  for (const request of guarded()) {
    const { status, body } = await send(operator.session, request);
    expect([status, body], request[1]).toEqual([
      403,
      expect.stringContaining('"SECOND_FACTOR_STEP_UP"'),
    ]);
  }
  expect(await stored()).toEqual(before);
  // Neither a key nor money.
  await works(operator.session, ['PATCH', `/providers/${providerId}`, { name: randomUUID() }]);

  expect((await operator.verify(operator.nextCode())).statusCode).toBe(200);
  for (const request of guarded()) await works(operator.session, request);
  expect(await stored()).toMatchObject({ entries: before.entries + 2, costs: before.costs + 1 });
});
