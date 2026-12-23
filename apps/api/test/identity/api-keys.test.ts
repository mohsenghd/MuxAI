import { Controller, Get, Post } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ACCESS_PORT,
  DIRECTORY_PORT,
  EVENT_BUS,
  type AccessPort,
  type CreatedApiKeyDto,
  type DirectoryPort,
  type DomainEvent,
  type EventBus,
  type Principal,
} from '@muxai/contracts';
import { ApiKeyAuth, CurrentPrincipal } from '../../src/common/auth/decorators.ts';
import { InProcessEventBus } from '../../src/common/events/in-process-event-bus.ts';
import { ApiKeyVerifier } from '../../src/domains/identity/api-keys/api-key-verifier.ts';
import { createUser, createWorkspaceWith, login, startTestApp, type SessionClient, type TestApp } from './helpers.ts';

@ApiKeyAuth()
@Controller('v1/_whoami')
class WhoAmIController {
  @Get()
  get(@CurrentPrincipal() principal: Principal) {
    return principal;
  }
  @Post()
  post(@CurrentPrincipal() principal: Principal) {
    return principal;
  }
}

const KEYS = '/api/workspaces/current/api-keys';

describe('API keys', () => {
  let t: TestApp;
  let admin: SessionClient;
  let workspaceId: string;

  beforeAll(async () => {
    t = await startTestApp({ controllers: [WhoAmIController] });
    const actor = await createUser(t);
    workspaceId = await createWorkspaceWith(t, actor);
    admin = await login(t, actor);
  });
  afterAll(async () => {
    await t.app.close();
  });
  afterEach(() => t.clock.reset());

  const create = async (body: object = {}): Promise<CreatedApiKeyDto> => {
    const res = await admin.request('POST', KEYS, { name: 'test key', ...body });
    expect(res.statusCode).toBe(201);
    return res.json<{ data: CreatedApiKeyDto }>().data;
  };
  const whoami = (headers: Record<string, string>, query = '') =>
    t.app.inject({ method: 'GET', url: `/v1/_whoami${query}`, headers });
  const bearer = (key: string) => whoami({ authorization: `Bearer ${key}` });

  it('shows the secret once and stores only a verifier', async () => {
    const { apiKey, secret } = await create({ spendingLimit: '25.000000000', allowedModels: ['m1', 'm1', 'm2'] });
    expect(secret).toMatch(/^mux_[a-z0-9]{16}_[A-Za-z0-9_-]{43}$/);
    expect(apiKey).toMatchObject({
      status: 'ACTIVE',
      spendingLimit: '25.000000000',
      allowedModels: ['m1', 'm2'],
      createdByUserId: admin.me.user.id,
      ownerUserId: null,
    });
    const secretPart = secret.slice(21);
    const row = await t.db.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } });
    expect(row.verifier).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify({ ...row, spendingLimitNano: null })).not.toContain(secretPart);

    const list = await admin.request('GET', KEYS);
    expect(list.json().data.map((k: { id: string }) => k.id)).toContain(apiKey.id);
    expect(list.body).not.toContain(secretPart);
    expect(list.body).not.toContain(row.verifier);
    const directory = t.app.get<DirectoryPort>(DIRECTORY_PORT);
    expect(await directory.getApiKeySpendingLimit(workspaceId, apiKey.id)).toBe(25_000_000_000n);
    await expect(directory.getApiKeySpendingLimit('other', apiKey.id)).rejects.toThrow(/not found/);
  });

  it('authenticates from every supported location', async () => {
    const { apiKey, secret } = await create();
    const expected = { kind: 'api_key', apiKeyId: apiKey.id, workspaceId, ownerUserId: null };
    for (const res of [
      await bearer(secret),
      await whoami({ 'x-api-key': secret }),
      await whoami({ 'x-goog-api-key': secret }),
      await whoami({ authorization: 'Bearer placeholder', 'x-api-key': secret }),
    ]) {
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(expected);
    }
  });

  it('accepts ?key= on the Gemini dialect only, and logs it redacted', async () => {
    const { secret } = await create();
    const status = async (url: string) => (await t.app.inject({ method: 'GET', url })).statusCode;
    expect(await status(`/v1beta/models?key=${secret}`)).toBe(200);
    for (const url of [
      `/v1/models?key=${secret}`,
      `/v1/_whoami?key=${secret}`,
      `/v1/models?key=${secret}&x=/v1beta/`,
      `/v1/models?%6bey=${secret}`,
    ]) {
      expect(await status(url), url.replace(secret, '...')).toBe(401);
    }
    // The headers work on both, also next to a key in the URL that is ignored.
    for (const url of ['/v1/models', '/v1beta/models', '/v1/models?key=ignored']) {
      const res = await t.app.inject({ method: 'GET', url, headers: { 'x-goog-api-key': secret } });
      expect(res.statusCode, url).toBe(200);
    }
    const lines = t.logs().split('\n').filter((line) => line.includes('/v1beta/models?'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toContain('"/v1beta/models?key=[redacted]"');
    expect(t.logs()).not.toContain(secret.slice(21));
  });

  it('rejects missing, malformed, tampered and unknown keys', async () => {
    const { secret } = await create();
    const flipped = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A');
    const unknown = secret.replace(/^mux_[a-z0-9]{16}/, 'mux_aaaaaaaaaaaaaaaa');
    for (const key of ['', 'nope', 'mux_', secret.slice(0, 21), `${secret}x`, flipped, unknown]) {
      const res = await bearer(key);
      expect(res.statusCode).toBe(401);
    }
    expect((await whoami({})).statusCode).toBe(401);
  });

  it('does not accept a session on the API key surface, nor a key on the session surface', async () => {
    const { secret } = await create();
    expect((await admin.request('GET', '/v1/_whoami')).statusCode).toBe(401);
    const res = await t.app.inject({ method: 'GET', url: KEYS, headers: { authorization: `Bearer ${secret}` } });
    expect(res.statusCode).toBe(401);
  });

  it('stops working at the expiry time', async () => {
    const past = await admin.request('POST', KEYS, { name: 'k', expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(past.json().error.code).toBe('EXPIRY_IN_PAST');
    const { apiKey, secret } = await create({ expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect((await bearer(secret)).statusCode).toBe(200);
    t.clock.advance(3_600_001);
    expect((await bearer(secret)).statusCode).toBe(401);
    const list = await admin.request('GET', KEYS);
    expect(list.json().data.find((k: { id: string }) => k.id === apiKey.id).status).toBe('EXPIRED');
  });

  it('revokes once, immediately, with one event and one audit entry', async () => {
    const { apiKey, secret } = await create();
    const seen: DomainEvent[] = [];
    const bus = t.app.get<EventBus>(EVENT_BUS);
    bus.subscribe('apikey.revoked', () => {
      throw new Error('broken subscriber');
    });
    bus.subscribe('apikey.revoked', (event) => {
      if (event.apiKeyId === apiKey.id) seen.push(event);
    });
    const [a, b] = await Promise.all([
      admin.request('POST', `${KEYS}/${apiKey.id}/revoke`),
      admin.request('POST', `${KEYS}/${apiKey.id}/revoke`),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json().data.status).toBe('REVOKED');
    expect(b.json().data.revokedAt).toBe(a.json().data.revokedAt);
    expect((await bearer(secret)).statusCode).toBe(401);
    await t.app.get<InProcessEventBus>(EVENT_BUS).drain();
    expect(seen).toEqual([{ type: 'apikey.revoked', workspaceId, apiKeyId: apiKey.id }]);
    const audit = await t.db.auditLogEntry.findMany({ where: { targetId: apiKey.id }, orderBy: { occurredAt: 'asc' } });
    expect(audit.map((e) => [e.action, e.actorId, e.workspaceId])).toEqual([
      ['apikey.created', admin.me.user.id, workspaceId],
      ['apikey.revoked', admin.me.user.id, workspaceId],
    ]);
  });

  it('records last use at most once a minute', async () => {
    const { apiKey, secret } = await create();
    const lastUsed = async () => {
      await t.app.get(ApiKeyVerifier).flush();
      return (await t.db.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } })).lastUsedAt?.getTime();
    };
    expect(await lastUsed()).toBeUndefined();
    await bearer(secret);
    const first = await lastUsed();
    expect(first).toBeTypeOf('number');
    t.clock.advance(30_000);
    await bearer(secret);
    expect(await lastUsed()).toBe(first);
    t.clock.advance(31_000);
    await bearer(secret);
    expect(await lastUsed()).toBeGreaterThan(first ?? 0);
  });

  it('rejects keys of suspended workspaces and suspended owners', async () => {
    const owner = await createUser(t);
    await t.identity.ensureMembership({ workspaceId, userId: owner.userId, role: 'MEMBER' });
    const owned = await create({ ownerUserId: owner.userId });
    const service = await create();
    expect((await bearer(owned.secret)).json().ownerUserId).toBe(owner.userId);
    await t.db.membership.updateMany({ where: { userId: owner.userId }, data: { status: 'SUSPENDED' } });
    expect((await bearer(owned.secret)).statusCode).toBe(401);
    expect((await bearer(service.secret)).statusCode).toBe(200);

    await t.db.workspace.update({ where: { id: workspaceId }, data: { status: 'SUSPENDED' } });
    expect((await bearer(service.secret)).statusCode).toBe(401);
    await t.db.workspace.update({ where: { id: workspaceId }, data: { status: 'ACTIVE' } });
  });

  it('validates limits and owners', async () => {
    const outsider = await createUser(t);
    const bad = await admin.request('POST', KEYS, { name: 'k', ownerUserId: outsider.userId });
    expect(bad.json().error.code).toBe('OWNER_NOT_A_MEMBER');
    const huge = await admin.request('POST', KEYS, { name: 'k', spendingLimit: '99999999999.000000000' });
    expect(huge.statusCode).toBe(400);
    expect(huge.json().error).toMatchObject({ code: 'VALIDATION_ERROR', details: { issues: [{ path: 'spendingLimit' }] } });
    expect((await admin.request('POST', KEYS, { name: 'k', spendingLimit: '-1.000000000' })).statusCode).toBe(400);
    expect((await admin.request('POST', KEYS, { name: 'k', spendingLimit: 5 })).statusCode).toBe(400);
    expect((await create({ spendingLimit: '0.000000000' })).apiKey.spendingLimit).toBe('0.000000000');
  });

  it('stores the same limit however the amount is typed, on create and on update', async () => {
    const limitOf = async (id: string) =>
      (await t.db.apiKey.findUniqueOrThrow({ where: { id } })).spendingLimitNano;
    for (const spendingLimit of ['5', '5.0', '5.000000000']) {
      const { apiKey } = await create({ spendingLimit });
      expect(apiKey.spendingLimit).toBe('5.000000000');
      expect(await limitOf(apiKey.id)).toBe(5_000_000_000n);
      await admin.request('PATCH', `${KEYS}/${apiKey.id}`, { spendingLimit: '2.5' });
      expect(await limitOf(apiKey.id)).toBe(2_500_000_000n);
      await admin.request('PATCH', `${KEYS}/${apiKey.id}`, { spendingLimit: null });
      expect(await limitOf(apiKey.id)).toBeNull();
    }
    for (const spendingLimit of ['', '1e3', '5.0000000001', '+5']) {
      expect((await admin.request('POST', KEYS, { name: 'k', spendingLimit })).statusCode, spendingLimit).toBe(400);
    }
  });

  it('intersects workspace, member and key model restrictions', async () => {
    const actor = await createUser(t);
    const ws = await t.identity.ensureWorkspace({ name: 'restricted', allowedModels: ['a', 'b', 'c'] });
    await t.identity.ensureMembership({ workspaceId: ws.id, userId: actor.userId, role: 'ADMIN', allowedModels: ['b', 'c'] });
    const session = await login(t, actor);
    const key = (await session.request('POST', KEYS, { name: 'k', ownerUserId: actor.userId, allowedModels: ['c', 'd'] }))
      .json<{ data: CreatedApiKeyDto }>().data.apiKey;
    const access = t.app.get<AccessPort>(ACCESS_PORT);
    const forKey = (ownerUserId: string | null) =>
      access.getModelAccess({ kind: 'api_key', apiKeyId: key.id, workspaceId: ws.id, ownerUserId });
    expect((await forKey(actor.userId)).allowedModels).toEqual(['c']);
    expect((await forKey(null)).allowedModels).toEqual(['c']);
    const open = await create();
    expect(
      await access.getModelAccess({ kind: 'api_key', apiKeyId: open.apiKey.id, workspaceId, ownerUserId: null }),
    ).toEqual({ allowedModels: null });
    // A key looked up under the wrong workspace permits nothing.
    expect(
      await access.getModelAccess({ kind: 'api_key', apiKeyId: open.apiKey.id, workspaceId: ws.id, ownerUserId: null }),
    ).toEqual({ allowedModels: [] });
  });

  it('rotates in place: one new secret, the old one dead, the record and its cap kept', async () => {
    const { apiKey, secret } = await create({ spendingLimit: '5.000000000' });
    const rotate = () => admin.request('POST', `${KEYS}/${apiKey.id}/rotate`);
    const rotated = (await rotate()).json<{ data: CreatedApiKeyDto }>().data;
    expect(rotated.apiKey).toMatchObject({ id: apiKey.id, spendingLimit: '5.000000000', status: 'ACTIVE' });
    expect(rotated.apiKey.rotatedAt).not.toBeNull();
    expect((await bearer(secret)).statusCode).toBe(401);
    expect((await bearer(rotated.secret)).statusCode).toBe(200);

    // Of several simultaneous rotations, only secrets that were not replaced again may work.
    const race = await Promise.all([rotate(), rotate(), rotate()]);
    const secrets = race.filter((r) => r.statusCode === 200).map((r) => r.json<{ data: CreatedApiKeyDto }>().data.secret);
    const statuses = await Promise.all(secrets.map(async (s) => (await bearer(s)).statusCode));
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);

    await admin.request('POST', `${KEYS}/${apiKey.id}/revoke`);
    expect((await rotate()).json().error.code).toBe('API_KEY_NOT_ACTIVE');
  });

  it('updates only the given fields, extends an expired key and refuses a revoked one', async () => {
    const { apiKey, secret } = await create({ spendingLimit: '5.000000000', allowedModels: ['m1'] });
    const patch = (body: object) => admin.request('PATCH', `${KEYS}/${apiKey.id}`, body);
    const soon = new Date(t.clock.now().getTime() + 60_000).toISOString();
    expect((await patch({ name: 'renamed', expiresAt: soon })).json().data).toMatchObject({
      name: 'renamed',
      expiresAt: soon,
      spendingLimit: '5.000000000',
      allowedModels: ['m1'],
    });
    t.clock.advance(61_000);
    expect((await bearer(secret)).statusCode).toBe(401);
    expect((await patch({ expiresAt: soon })).json().error.code).toBe('EXPIRY_IN_PAST');
    const cleared = (await patch({ expiresAt: null, spendingLimit: null, allowedModels: null })).json().data;
    expect(cleared).toMatchObject({ status: 'ACTIVE', expiresAt: null, spendingLimit: null, allowedModels: null });
    expect((await bearer(secret)).statusCode).toBe(200);

    await admin.request('POST', `${KEYS}/${apiKey.id}/revoke`);
    expect((await patch({ name: 'x' })).json().error.code).toBe('API_KEY_NOT_ACTIVE');
  });

  it('never writes secrets to the log', async () => {
    const { secret } = await create();
    await bearer(secret);
    await whoami({ 'x-api-key': secret });
    await whoami({}, `?key=${secret}&%6bey=${secret}`);
    await t.app.inject({ method: 'GET', url: `/v1/missing?key=${secret}` });
    const logs = t.logs();
    expect(logs).toContain('/v1/_whoami?key=[redacted]');
    expect(logs).not.toContain(secret.slice(21));
    expect(logs).not.toContain(admin.token);
    expect(logs).not.toContain(admin.me.csrfToken);
  });
});
