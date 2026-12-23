// H3: whoever gives somebody admin rights over a workspace, or hands the workspace over, needs the
// second factor: a second person would otherwise be the way around it.
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { CreatedCustomer, CreatedInvitation } from '@muxai/contracts';
import { FactoredOperator, fingerprint } from '../supply/adversarial/second-factor.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  uniqueEmail,
  type SessionClient,
  type TestApp,
} from './helpers.ts';

type Request = [method: 'POST' | 'PATCH', path: string, body?: object];
const WS = '/api/workspaces/current';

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

/** The data of a success, the code of a refusal. */
const send = async <T>(session: SessionClient, [method, path, body]: Request): Promise<T> => {
  const res = await session.request(method, path, body);
  return (res.statusCode < 300 ? res.json().data : res.json().error.code) as T;
};
const works = async (session: SessionClient, requests: Request[]) => {
  for (const request of requests) expect(await send(session, request), request[1]).toBeTypeOf('object');
};
const refused = async (session: SessionClient, requests: Request[], code: string) => {
  const before = await fingerprint(t);
  for (const request of requests) expect(await send(session, request), JSON.stringify(request)).toBe(code);
  expect(await fingerprint(t)).toEqual(before);
};

/** `userId` is the admin of a reseller workspace, and an operator. */
const requestsOf = async (session: SessionClient, userId: string) => {
  const { workspaceId } = await t.db.membership.findFirstOrThrow({ where: { userId } });
  const [member, admin, suspended] = [
    await addMember(t, workspaceId),
    await addMember(t, workspaceId, 'ADMIN'),
    await addMember(t, workspaceId, 'ADMIN'),
  ];
  await works(session, [['POST', `${WS}/members/${suspended.userId}/suspend`]]);
  const customers = '/api/reseller/customers';
  const empty: Request = ['POST', customers, { name: 'Customer', adminEmail: uniqueEmail() }];
  const { customer } = await send<CreatedCustomer>(session, empty);
  const foreign = `/api/admin/workspaces/${await createWorkspaceWith(t, await createUser(t))}`;
  const stopped = `/api/admin/workspaces/${await createWorkspaceWith(t, await createUser(t))}`;
  await t.db.workspace.update({ where: { id: stopped.split('/').at(-1)! }, data: { status: 'SUSPENDED' } });
  const invited: Request = ['POST', `${WS}/invitations`, { email: uniqueEmail(), role: 'ADMIN' }];
  const { invitation } = await send<CreatedInvitation>(session, invited);
  const guarded: Request[] = [
    ['POST', `${WS}/invitations`, { email: uniqueEmail(), role: 'ADMIN' }],
    ['POST', `${WS}/invitations/${invitation.id}/resend`],
    ['PATCH', `${WS}/members/${member.userId}`, { role: 'ADMIN' }],
    ['POST', `${WS}/members/${suspended.userId}/reactivate`],
    ['POST', `${customers}/${customer.id}/admin-invitation`, { email: uniqueEmail() }],
    ['POST', `${foreign}/admin-invitation`, { email: uniqueEmail() }],
    ['POST', `${foreign}/link-reseller`, { resellerWorkspaceId: workspaceId }],
    ['POST', `${stopped}/reactivate`],
  ];
  const open: Request[] = [
    ['POST', `${WS}/invitations`, { email: uniqueEmail() }],
    ['POST', `${WS}/invitations`, { email: uniqueEmail(), role: 'MEMBER' }],
    ['PATCH', `${WS}/members/${member.userId}`, { allowedModels: ['model-a'] }],
    ['PATCH', `${WS}/members/${admin.userId}`, { role: 'MEMBER' }],
    ['POST', `${foreign}/unlink-reseller`],
    ['POST', `${stopped}/suspend`],
  ];
  return { guarded, open };
};

it('asks a user with a second factor for a recent proof, and only for what gives rights', async () => {
  const factor = await FactoredOperator.create(t);
  const { guarded, open } = await requestsOf(factor.session, factor.actor.userId);
  factor.outlive();
  await refused(factor.session, guarded, 'SECOND_FACTOR_STEP_UP');
  // A role that is not plainly MEMBER does not get past the question.
  const odd = [null, 'admin', ' ADMIN', 0, ['MEMBER'], { value: 'MEMBER' }].flatMap((role): Request[] => [
    ['POST', `${WS}/invitations`, { email: uniqueEmail(), role }],
    ['PATCH', `${WS}/members/nobody`, { role }],
  ]);
  await refused(factor.session, odd, 'SECOND_FACTOR_STEP_UP');
  await works(factor.session, open);
  expect((await factor.verify(factor.nextCode())).statusCode).toBe(200);
  await works(factor.session, guarded);
});

it('refuses an operator without the second factor that operators must have', async () => {
  const actor = await createUser(t, { isPlatformOperator: true });
  const id = await createWorkspaceWith(t, actor);
  await t.db.workspace.update({ where: { id }, data: { isReseller: true } });
  const session = await login(t, actor);
  const { guarded, open } = await requestsOf(session, actor.userId);
  t.env.OPERATOR_SECOND_FACTOR = 'required';
  await refused(session, guarded, 'SECOND_FACTOR_ENROLMENT_REQUIRED');
  await works(session, open);
});

it('changes nothing for a workspace admin without a second factor', async () => {
  const actor = await createUser(t);
  const id = await createWorkspaceWith(t, actor);
  await t.db.workspace.update({ where: { id }, data: { isReseller: true } });
  const session = await login(t, actor);
  const { guarded, open } = await requestsOf(session, actor.userId);
  t.env.OPERATOR_SECOND_FACTOR = 'required';
  const own = ([, path]: Request) => !path.startsWith('/api/admin/');
  await works(session, [...guarded.filter(own), ...open.filter(own)]);
});
