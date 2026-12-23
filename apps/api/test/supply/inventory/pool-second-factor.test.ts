// H3 on pools, the dedication of accounts and workspace profiles: what gives a workspace access to supplier capacity, or starts
// a pool again, needs the second factor; pausing and taking out work at once.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { SupplyPoolDto } from '@muxai/contracts';
import {
  createUser,
  createWorkspaceWith,
  login,
  type SessionClient,
} from '../../identity/helpers.ts';
import { FactoredOperator, fingerprint } from '../adversarial/second-factor.ts';
import { approved, BASE, newAccount, startInventory, type Inventory } from './harness.ts';

type Request = [method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object];

let i: Inventory;
beforeAll(async () => {
  i = await startInventory();
});
beforeEach(() => {
  i.t.clock.reset();
  i.t.env.OPERATOR_SECOND_FACTOR = 'optional';
});
afterAll(async () => {
  await i.t.app.close();
});

const works = async (session: SessionClient, requests: Request[]) => {
  for (const [method, path, body] of requests) {
    const res = await session.request(method, `${BASE}${path}`, body);
    expect(res.statusCode, `${path} ${JSON.stringify(body)}: ${res.body}`).toBeLessThan(300);
    // A bulk action answers 200 with a result for each row.
    if (path.endsWith('/bulk')) expect(res.json().data).toMatchObject({ succeeded: 1, failed: 0 });
  }
};
const refused = async (session: SessionClient, requests: Request[], code: string) => {
  const before = await fingerprint(i.t);
  for (const [method, path, body] of requests) {
    const res = await session.request(method, `${BASE}${path}`, body);
    expect(
      [res.statusCode, res.json().error?.code],
      `${method} ${path} ${JSON.stringify(body)}`,
    ).toEqual([403, code]);
  }
  expect(await fingerprint(i.t)).toEqual(before);
};

/** `open` can be sent before `guarded`; both succeed in their order. */
async function requests() {
  const newPool = () => i.ok<SupplyPoolDto>('POST', '/pools', { name: `Pool ${randomUUID()}` });
  const agreement = await approved(i);
  const [first, second] = [
    await newAccount(i, agreement.id),
    await newAccount(i, agreement.id),
  ] as const;
  const [pool, closing] = [`/pools/${(await newPool()).id}`, `/pools/${(await newPool()).id}`];
  const poolId = pool.split('/').at(-1);
  for (const { id } of [first, second]) await i.ok('PUT', `${pool}/members/${id}`, {});
  const workspaceId = await createWorkspaceWith(i.t, await createUser(i.t));
  const bulk = (action: string, extra: object = {}): Request => [
    'POST',
    '/accounts/bulk',
    { action, accountIds: [second.id], ...extra },
  ];
  const member = `${pool}/members/${first.id}`;
  const account = `/accounts/${first.id}`;
  const open: Request[] = [
    ['PATCH', account, { displayName: `Renamed ${randomUUID()}`, maxConcurrency: 2 }],
    ['PATCH', pool, { description: 'described' }],
    ['PATCH', pool, { priority: 5, maxConcurrency: 3, sharedOverflowAllowed: false }],
    ['PATCH', pool, { status: 'PAUSED' }],
    ['PATCH', closing, { status: 'ARCHIVED' }],
    ['PUT', member, { enabled: false }],
    bulk('set_warning_days', { warningDays: [7] }),
    bulk('remove_from_pool', { poolId }),
  ];
  const guarded: Request[] = [
    ['PATCH', pool, { status: 'ACTIVE' }],
    ['PATCH', pool, { status: 'PAUSED', authorizedWorkspaceIds: [workspaceId] }],
    ['PATCH', pool, { authorizedWorkspaceIds: null }],
    ['PATCH', pool, { dedicatedWorkspaceId: workspaceId }],
    ['PATCH', pool, { sharedOverflowAllowed: true }],
    ['PATCH', pool, { dedicatedWorkspaceId: null }],
    ['PUT', member, {}],
    ['PUT', member, { enabled: true }],
    bulk('add_to_pool', { poolId }),
    ['PATCH', account, { dedicatedWorkspaceId: workspaceId }],
    ['PATCH', account, { dedicatedWorkspaceId: null, notes: 'open to all again' }],
    [
      'PUT',
      `/workspace-profiles/${workspaceId}`,
      { segment: 'enterprise', dataTags: [], dedicatedMode: 'SHARED_ONLY' },
    ],
  ];
  const odd: Request[] = [
    ...[null, 'active', 'PAUSED ', ['PAUSED'], 0, { value: 'PAUSED' }].map((status): Request => [
      'PATCH',
      pool,
      { status },
    ]),
    ...[null, 'false', 0, 1, [false]].flatMap((value): Request[] => [
      ['PATCH', pool, { sharedOverflowAllowed: value }],
      ['PUT', member, { enabled: value }],
    ]),
    ['PUT', member, [{ enabled: false }]],
    ['PATCH', account, { dedicatedWorkspaceId: 0 }],
  ];
  return { open, guarded, odd };
}

it('asks for a recent proof, and stopping never does', async () => {
  const factor = await FactoredOperator.create(i.t);
  const { open, guarded, odd } = await requests();
  factor.outlive();
  await refused(factor.session, [...guarded, ...odd], 'SECOND_FACTOR_STEP_UP');
  await works(factor.session, open);
  expect((await factor.verify(factor.nextCode())).statusCode).toBe(200);
  await works(factor.session, guarded);
});

it('refuses an operator without the second factor that operators must have', async () => {
  const session = await login(i.t, await createUser(i.t, { isPlatformOperator: true }));
  const { open, guarded, odd } = await requests();
  i.t.env.OPERATOR_SECOND_FACTOR = 'required';
  await refused(session, [...guarded, ...odd], 'SECOND_FACTOR_ENROLMENT_REQUIRED');
  await works(session, open);
});
