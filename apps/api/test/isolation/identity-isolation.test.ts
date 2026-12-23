// Acceptance Test B (workspace isolation), identity part: sessions and API keys.
import { Controller, Get } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiKeyDto, CreatedApiKeyDto, Principal } from '@muxai/contracts';
import { ApiKeyAuth, CurrentPrincipal, RequireOperator, RequireReseller } from '../../src/common/auth/decorators.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';

@Controller()
class ProbeController {
  @ApiKeyAuth()
  @Get('v1/_ws')
  ws(@CurrentPrincipal() principal: Principal) {
    return { workspaceId: principal.workspaceId };
  }
  @RequireOperator()
  @Get('api/admin/_probe')
  admin() {
    return { ok: true };
  }
  @RequireReseller()
  @Get('api/reseller/_probe')
  reseller() {
    return { ok: true };
  }
}

const KEYS = '/api/workspaces/current/api-keys';

describe('Test B: workspace isolation', () => {
  let t: TestApp;
  let a: SessionClient;
  let b: SessionClient;
  let wsA: string;
  let wsB: string;
  let keyA: CreatedApiKeyDto;
  let keyB: CreatedApiKeyDto;

  beforeAll(async () => {
    t = await startTestApp({ controllers: [ProbeController] });
    const [userA, userB] = [await createUser(t), await createUser(t)];
    wsA = await createWorkspaceWith(t, userA);
    wsB = await createWorkspaceWith(t, userB);
    a = await login(t, userA);
    b = await login(t, userB);
    keyA = (await a.request('POST', KEYS, { name: 'A' })).json<{ data: CreatedApiKeyDto }>().data;
    keyB = (await b.request('POST', KEYS, { name: 'B' })).json<{ data: CreatedApiKeyDto }>().data;
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('lists only the keys of the active workspace, whatever the client asks for', async () => {
    for (const url of [KEYS, `${KEYS}?workspaceId=${wsB}`]) {
      const res = await a.request('GET', url, undefined, { 'x-workspace-id': wsB });
      expect(res.json<{ data: ApiKeyDto[] }>().data.map((k) => k.id)).toEqual([keyA.apiKey.id]);
    }
  });

  it('answers 404 when revoking a key of another workspace, exactly like a missing one', async () => {
    const foreign = await a.request('POST', `${KEYS}/${keyB.apiKey.id}/revoke`, { workspaceId: wsB });
    const missing = await a.request('POST', `${KEYS}/does-not-exist/revoke`);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(missing.json());
    const row = await t.db.apiKey.findUniqueOrThrow({ where: { id: keyB.apiKey.id } });
    expect(row.status).toBe('ACTIVE');
    expect(await t.db.auditLogEntry.count({ where: { targetId: keyB.apiKey.id, action: 'apikey.revoked' } })).toBe(0);
  });

  it('creates keys only in the active workspace', async () => {
    const res = await a.request('POST', KEYS, { name: 'smuggled', workspaceId: wsB });
    expect(res.statusCode).toBe(201);
    const row = await t.db.apiKey.findUniqueOrThrow({ where: { id: res.json().data.apiKey.id } });
    expect(row.workspaceId).toBe(wsA);
  });

  it('refuses to activate a workspace the user does not belong to, with 404', async () => {
    const res = await a.request('POST', '/api/me/active-workspace', { workspaceId: wsB });
    expect(res.statusCode).toBe(404);
    expect((await a.request('GET', '/api/me')).json().data.activeWorkspaceId).toBe(wsA);
  });

  it('gives no access when the session row points at a foreign workspace', async () => {
    const user = await createUser(t);
    await createWorkspaceWith(t, user);
    const session = await login(t, user);
    await t.db.session.updateMany({ where: { userId: user.userId }, data: { activeWorkspaceId: wsB } });
    const res = await session.request('GET', KEYS);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('NO_ACTIVE_WORKSPACE');
    expect((await session.request('GET', '/api/me')).json().data.activeWorkspaceId).toBeNull();
  });

  it('binds an API key to its own workspace', async () => {
    for (const [key, workspaceId] of [
      [keyA, wsA],
      [keyB, wsB],
    ] as const) {
      const res = await t.app.inject({
        method: 'GET',
        url: `/v1/_ws?workspaceId=${wsB}`,
        headers: { authorization: `Bearer ${key.secret}`, 'x-workspace-id': wsB },
      });
      expect(res.json()).toEqual({ workspaceId });
    }
  });

  it("does not combine one key's ID with another key's secret", async () => {
    const mixed = keyA.secret.slice(0, 21) + keyB.secret.slice(21);
    const res = await t.app.inject({ method: 'GET', url: '/v1/_ws', headers: { 'x-api-key': mixed } });
    expect(res.statusCode).toBe(401);
  });

  it('keeps members, admins, resellers and operators apart', async () => {
    const member = await createUser(t);
    await t.identity.ensureMembership({ workspaceId: wsA, userId: member.userId, role: 'MEMBER' });
    const memberSession = await login(t, member);
    expect((await memberSession.request('GET', KEYS)).statusCode).toBe(403);
    expect((await a.request('GET', '/api/admin/_probe')).statusCode).toBe(403);
    expect((await a.request('GET', '/api/reseller/_probe')).statusCode).toBe(403);
    await t.identity.setReseller(wsA, true);
    expect((await a.request('GET', '/api/reseller/_probe')).statusCode).toBe(200);
    expect((await memberSession.request('GET', '/api/reseller/_probe')).statusCode).toBe(403);

    // An operator without a membership reaches operator routes and no workspace data.
    const operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    expect(operator.me.activeWorkspaceId).toBeNull();
    expect((await operator.request('GET', '/api/admin/_probe')).statusCode).toBe(200);
    expect((await operator.request('GET', KEYS)).statusCode).toBe(403);
    expect((await operator.request('GET', '/api/reseller/_probe')).statusCode).toBe(403);
  });
});
