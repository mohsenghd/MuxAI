// A signed-in member of a fresh workspace on the real app, with a seat on a plan unless told not to.
import { expect } from 'vitest';
import { CSRF_HEADER, SESSION_COOKIE, type PlanInput, type StudioContextDto } from '@muxai/contracts';
import { createUser, createWorkspaceWith, login, type TestApp } from '../identity/helpers.ts';
import { principalOf, type Billing } from './subscription.ts';

export type Member = Awaited<ReturnType<typeof member>>;

export async function member(
  t: TestApp,
  billing: Billing,
  { plan = {}, workspaceId }: { plan?: Partial<PlanInput> | null; workspaceId?: string } = {},
) {
  const actor = await createUser(t);
  let workspace = workspaceId;
  if (workspace) await t.identity.ensureMembership({ workspaceId: workspace, userId: actor.userId, role: 'MEMBER' });
  else {
    workspace = await createWorkspaceWith(t, actor);
    if (plan) await billing.subscribe(principalOf(actor.userId, workspace), actor.userId, plan);
  }
  const session = await login(t, actor);
  const headers = { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken };
  const cookies = { [SESSION_COOKIE]: session.token };
  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    t.app.inject({ method, url: `/api/studio${url}`, cookies, headers, ...(payload ? { payload } : {}) });
  const data = async <T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object): Promise<T> => {
    const res = await call(method, url, payload);
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json<{ data: T }>().data;
  };
  /** Multipart upload; `fields` precede the file. */
  const upload = (url: string, name: string, body: Buffer | string, fields: Record<string, string> = {}) => {
    const boundary = 'studio-test-boundary';
    const head =
      Object.entries(fields)
        .map(([key, value]) => `--${boundary}\r\ncontent-disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`)
        .join('') +
      `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`;
    return t.app.inject({
      method: 'POST',
      url: `/api/studio${url}`,
      cookies,
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([Buffer.from(head), Buffer.from(body), Buffer.from(`\r\n--${boundary}--\r\n`)]),
    });
  };
  const consumed = async (): Promise<bigint> =>
    BigInt((await data<StudioContextDto>('GET', '/context')).allowance!.consumed.replace('.', ''));
  return { userId: actor.userId, workspaceId: workspace, cookies, call, data, upload, consumed };
}
