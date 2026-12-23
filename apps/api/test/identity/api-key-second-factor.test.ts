// H3 on the settings of an API key: an edit can revive an expired key or lift its cap, so it needs
// the same proof as creating one. A new name and revoking do not.
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { ApiKeyDto, CreatedApiKeyDto } from '@muxai/contracts';
import { FactoredOperator, fingerprint } from '../supply/adversarial/second-factor.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

const KEYS = '/api/workspaces/current/api-keys';
const DAY = 86_400_000;

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp({ env: { OPERATOR_SECOND_FACTOR: 'optional' } });
});
beforeEach(() => {
  t.clock.reset();
  t.env.OPERATOR_SECOND_FACTOR = 'optional';
});
afterAll(async () => {
  await t.app.close();
});

const inDays = (days: number) => new Date(t.clock.now().getTime() + days * DAY).toISOString();
const newKey = async (session: SessionClient) => {
  const res = await session.request('POST', KEYS, {
    name: 'limited',
    spendingLimit: '5',
    allowedModels: ['model-a'],
    expiresAt: inDays(1),
  });
  expect(res.statusCode, res.body).toBe(201);
  return `${KEYS}/${res.json<{ data: CreatedApiKeyDto }>().data.apiKey.id}`;
};
const edits = (ownerUserId: string): object[] => [
  { spendingLimit: null },
  { spendingLimit: '1' },
  { expiresAt: null },
  { expiresAt: inDays(30) },
  { allowedModels: null },
  { ownerUserId },
  { name: 'also renamed', spendingLimit: '500' },
];
const refused = async (session: SessionClient, key: string, bodies: object[], code: string) => {
  const before = await fingerprint(t);
  for (const body of bodies) {
    const res = await session.request('PATCH', key, body);
    expect([res.statusCode, res.json().error?.code], JSON.stringify(body)).toEqual([403, code]);
  }
  expect(await fingerprint(t)).toEqual(before);
};
const works = async (session: SessionClient, key: string, bodies: object[]) => {
  for (const body of bodies) {
    const res = await session.request('PATCH', key, body);
    expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(200);
  }
};
const revoke = async (session: SessionClient, key: string) => {
  const res = await session.request('POST', `${key}/revoke`);
  expect(res.json<{ data: ApiKeyDto }>().data.status, res.body).toBe('REVOKED');
};

it('asks for a recent proof for everything but the name', async () => {
  const factor = await FactoredOperator.create(t);
  const { session, actor } = factor;
  const [key, stopped] = [await newKey(session), await newKey(session)];
  factor.outlive();
  // The schema would drop or refuse the last ones; the guard does not count on it.
  const odd = [{ Name: 'x' }, { name: 'x', spendingLimit: 0 }, { spendingLimits: '1' }, [{}]];
  await refused(session, key, [...edits(actor.userId), ...odd], 'SECOND_FACTOR_STEP_UP');
  await works(session, key, [{ name: 'renamed' }]);
  await revoke(session, stopped);
  expect((await factor.verify(factor.nextCode())).statusCode).toBe(200);
  await works(session, key, edits(actor.userId));
});

it('refuses an operator without the second factor that operators must have', async () => {
  const actor = await createUser(t, { isPlatformOperator: true });
  await createWorkspaceWith(t, actor);
  const session = await login(t, actor);
  const key = await newKey(session);
  t.env.OPERATOR_SECOND_FACTOR = 'required';
  await refused(session, key, edits(actor.userId), 'SECOND_FACTOR_ENROLMENT_REQUIRED');
  await works(session, key, [{ name: 'renamed' }]);
  await revoke(session, key);
});

it('changes nothing for a workspace admin without a second factor', async () => {
  const actor = await createUser(t);
  await createWorkspaceWith(t, actor);
  const session = await login(t, actor);
  t.env.OPERATOR_SECOND_FACTOR = 'required';
  await works(session, await newKey(session), [{ name: 'renamed' }, ...edits(actor.userId)]);
});
