import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CREDENTIAL_VAULT_PORT,
  type CredentialVaultPort,
  type SupplyAccountDto,
  type SupplyCredentialDto,
} from '@muxai/contracts';
import { CredentialsService } from '../../../src/domains/supply/inventory/credentials.service.ts';
import {
  activeAccount,
  apiKey,
  approved,
  BASE,
  newAccount,
  startInventory,
  type Inventory,
} from './harness.ts';

/** A promise that a test resolves by hand. */
function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const ARCHIVE = { reason: 'replaced by another account' };
const takeOver = { reason: 'the subscription continues here' };

describe('supply credentials', () => {
  let i: Inventory;
  let agreementId: string;
  beforeAll(async () => {
    i = await startInventory();
    agreementId = (await approved(i)).id;
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const get = (id: string) => i.ok<SupplyAccountDto>('GET', `/accounts/${id}`);

  it('returns kind, last four characters and time, and never the secret', async () => {
    const { id } = await newAccount(i, agreementId);
    const secret = `syn_secret_${randomUUID()}`;
    const body = { credential: { kind: 'API_KEY', fields: { apiKey: secret } } };
    const answers = [
      await i.operator.request('PUT', `${BASE}/accounts/${id}/credential`, body),
      await i.operator.request('GET', `${BASE}/accounts/${id}/credential`),
      await i.operator.request('GET', `${BASE}/accounts/${id}`),
      await i.operator.request('GET', `${BASE}/accounts`),
      await i.operator.request('GET', `${BASE}/accounts/${id}/events`),
    ];
    for (const res of answers) {
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(secret);
    }
    const read = answers[1]?.json<{ data: SupplyCredentialDto }>().data;
    expect(Object.keys(read ?? {}).sort()).toEqual(['kind', 'last4', 'updatedAt']);
    expect(read?.last4).toBe(secret.slice(-4));
    const audit = await i.t.db.auditLogEntry.findMany({ where: { targetId: id } });
    expect(JSON.stringify(audit)).not.toContain(secret);
    expect(i.t.logs()).not.toContain(secret);
    const row = await i.t.db.supplyCredential.findFirstOrThrow({
      where: { accounts: { some: { id } } },
    });
    expect(Buffer.from(row.encryptedSecret).includes(secret)).toBe(false);
    expect(await i.directory.credentialsOf(id)).toEqual({ apiKey: secret });
  });

  it('binds the blob to its own row', async () => {
    const [a, b] = [await newAccount(i, agreementId), await newAccount(i, agreementId)];
    for (const { id } of [a, b]) await i.ok('PUT', `/accounts/${id}/credential`, apiKey());
    const idOf = async (id: string) => (await get(id)).credentialId as string;
    const source = await i.t.db.supplyCredential.findUniqueOrThrow({
      where: { id: await idOf(a.id) },
    });
    const target = { where: { id: await idOf(b.id) } };
    const { encryptedSecret: own } = await i.t.db.supplyCredential.findUniqueOrThrow(target);
    await i.t.db.supplyCredential.update({
      ...target,
      data: { encryptedSecret: source.encryptedSecret },
    });
    await expect(i.directory.credentialsOf(b.id)).rejects.toThrow('could not be decrypted');
    // The key rotation suite reads every credential in this database.
    await i.t.db.supplyCredential.update({ ...target, data: { encryptedSecret: own } });
    const vault = i.t.app.get<CredentialVaultPort>(CREDENTIAL_VAULT_PORT);
    expect(() => vault.open(source.id, source.encryptedSecret)).toThrow();
    expect(vault.open(`supply-credential:${source.id}`, source.encryptedSecret)).toHaveProperty(
      'apiKey',
    );
  });

  it('accepts no password, cookie or session, by kind, by field or by content', async () => {
    const { id } = await newAccount(i, agreementId);
    const put = (credential: object) =>
      i.fails(400, 'PUT', `/accounts/${id}/credential`, { credential });
    for (const kind of ['PASSWORD', 'COOKIE', 'SESSION', 'SESSION_TOKEN', 'LOGIN', 'api_key'])
      await put({ kind, fields: { apiKey: 'a-long-enough-value' } });
    for (const field of ['password', 'cookie', 'sessionToken'])
      await put({ kind: 'API_KEY', fields: { apiKey: 'a-long-enough-value', [field]: 'x' } });
    for (const apiKey of [
      'Cookie: auth=abcdef0123456789',
      '__Secure-session=abcdef0123456789',
      'theme=dark; auth=abcdef0123456789',
    ])
      expect((await put({ kind: 'API_KEY', fields: { apiKey } })).code).toBe(
        'CREDENTIAL_NOT_PROGRAMMATIC',
      );
    expect((await get(id)).credentialId).toBeNull();
    // Base64 padding after letters that spell "sid" is an ordinary key.
    await i.ok('PUT', `/accounts/${id}/credential`, {
      credential: {
        kind: 'DOCUMENTED_TOKEN',
        fields: { accessToken: `QUJDsid${randomUUID().replaceAll('-', '')}==` },
      },
    });
  });

  it('never shares a credential, also not inside one agreement and connection', async () => {
    const providerId = `provider-${randomUUID()}`;
    const first = await activeAccount(i, agreementId, { providerId });
    const second = await newAccount(i, agreementId, { providerId });
    const link = (id: string) =>
      i.fails(409, 'POST', `/accounts/${id}/credential/link`, { credentialId: first.credentialId });
    expect((await link(second.id)).details?.reason).toEqual({
      code: 'CREDENTIAL_OF_OTHER_ACCOUNT',
      params: { accountId: first.id },
    });
    for (const stranger of [
      await newAccount(i, agreementId),
      await newAccount(i, (await approved(i)).id, { providerId }),
    ])
      expect((await link(stranger.id)).code).toBe('CREDENTIAL_NOT_SHAREABLE');
    // Its own credential is no other account's.
    await i.ok('POST', `/accounts/${first.id}/credential/link`, {
      credentialId: first.credentialId,
    });

    const change = apiKey();
    await i.ok('PUT', `/accounts/${second.id}/credential`, change);
    expect(await i.directory.credentialsOf(second.id)).toEqual(change.credential.fields);
    expect(await i.directory.credentialsOf(first.id)).not.toEqual(change.credential.fields);
    await i.ok('DELETE', `/accounts/${first.id}/credential`);
    expect(await i.t.db.supplyCredential.count({ where: { id: first.credentialId ?? '' } })).toBe(
      0,
    );
  });

  describe('while the connection moves to another address', () => {
    const provider = () =>
      i.t.db.gatewayProvider.create({
        data: {
          kind: 'openai_compatible',
          name: `Move ${randomUUID()}`,
          baseUrl: 'https://old.invalid/v1',
        },
      });
    const move = (id: string) =>
      i.operator.request('PATCH', `/api/admin/providers/${id}`, {
        baseUrl: 'https://new.invalid/v1',
      });
    const settled = async (work: Promise<unknown>) =>
      Promise.race([work.then(() => true), sleep(400).then(() => false)]);

    it('a move that comes second is refused', async () => {
      const { id: providerId } = await provider();
      const { id } = await newAccount(i, agreementId, { providerId });
      // Holds the storing transaction open right after the secret was written.
      const credentials = i.t.app.get(CredentialsService) as unknown as { attach: () => unknown };
      const attach = credentials.attach.bind(credentials);
      const gate = signal();
      const reached = signal();
      const spy = vi.spyOn(credentials, 'attach').mockImplementation(async (...args: []) => {
        reached.resolve();
        await gate.promise;
        return attach(...args);
      });
      const storing = i.ok('PUT', `/accounts/${id}/credential`, apiKey());
      await reached.promise;
      const moving = move(providerId);
      expect(await settled(moving)).toBe(false);
      gate.resolve();
      await storing;
      spy.mockRestore();
      const res = await moving;
      expect([res.statusCode, res.json().error.code]).toEqual([409, 'PROVIDER_IN_USE_BY_SUPPLY']);
    });

    it.each(['set', 'link'])('%s waits for a move that comes first', async (way) => {
      const { id: providerId } = await provider();
      const { id } = await newAccount(i, agreementId, { providerId });
      const other = await newAccount(i, agreementId, { providerId });
      if (way === 'link') await i.ok('PUT', `/accounts/${other.id}/credential`, apiKey());
      const { credentialId } = await get(other.id);
      if (way === 'link') await i.ok('POST', `/accounts/${other.id}/archive`, ARCHIVE);
      const gate = signal();
      const locked = signal();
      const moving = i.t.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM gateway_providers WHERE id = ${providerId} FOR UPDATE`;
        locked.resolve();
        await gate.promise;
      });
      await locked.promise;
      const storing =
        way === 'set'
          ? i.ok('PUT', `/accounts/${id}/credential`, apiKey())
          : i.ok('POST', `/accounts/${id}/credential/link`, { credentialId, takeOver });
      expect(await settled(storing)).toBe(false);
      expect((await get(id)).credentialId).toBeNull();
      gate.resolve();
      await Promise.all([moving, storing]);
      expect((await get(id)).credentialId).not.toBeNull();
      expect((await move(providerId)).statusCode).toBe(409);
    });

    it.each(['set', 'link'])('%s refuses an address the operator did not see', async (way) => {
      const { id: providerId } = await provider();
      const { id, providerOrigin } = await newAccount(i, agreementId, { providerId });
      expect(providerOrigin).toBe('https://old.invalid');
      const rows = await i.ok<SupplyAccountDto[]>('GET', `/accounts?providerId=${providerId}`);
      expect(rows.map((row) => row.providerOrigin)).toEqual([providerOrigin]);
      const gate = signal();
      const locked = signal();
      const moving = i.t.db.$transaction(async (tx) => {
        await tx.gatewayProvider.update({
          where: { id: providerId },
          data: { baseUrl: 'https://new.invalid/v1' },
        });
        locked.resolve();
        await gate.promise;
      });
      await locked.promise;
      const other = await newAccount(i, agreementId, { providerId });
      const store = async (expectedOrigin: string | null, target = id) => {
        if (way === 'set')
          return i.operator.request('PUT', `${BASE}/accounts/${target}/credential`, {
            ...apiKey(),
            expectedOrigin,
          });
        return i.operator.request('POST', `${BASE}/accounts/${target}/credential/link`, {
          credentialId: (await get(other.id)).credentialId,
          expectedOrigin,
          takeOver,
        });
      };
      if (way === 'link') {
        // The key has to exist first, so here the move is over before the link is asked for.
        gate.resolve();
        await moving;
        await i.ok('PUT', `/accounts/${other.id}/credential`, apiKey());
        await i.ok('POST', `/accounts/${other.id}/archive`, ARCHIVE);
      }
      const storing = store(providerOrigin);
      if (way === 'set') expect(await settled(storing)).toBe(false);
      gate.resolve();
      await moving;
      const res = await storing;
      expect([res.statusCode, res.json().error]).toMatchObject([
        409,
        { code: 'PROVIDER_ORIGIN_CHANGED', details: { origin: 'https://new.invalid' } },
      ]);
      expect((await get(id)).credentialId).toBeNull();
      expect((await store(null)).statusCode).toBe(409);
      expect((await store((await get(id)).providerOrigin)).statusCode).toBe(200);
    });

    it('an account changes its connection under the same lock', async () => {
      const [from, to] = [await provider(), await provider()];
      for (const held of [from.id, to.id]) {
        const { id } = await newAccount(i, agreementId, { providerId: from.id });
        const gate = signal();
        const locked = signal();
        const holding = i.t.db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM gateway_providers WHERE id = ${held} FOR UPDATE`;
          locked.resolve();
          await gate.promise;
        });
        await locked.promise;
        const changing = i.ok('PATCH', `/accounts/${id}`, { providerId: to.id });
        expect(await settled(changing)).toBe(false);
        gate.resolve();
        await Promise.all([holding, changing]);
        expect((await get(id)).providerId).toBe(to.id);
      }
    });
  });

  it('never carries a credential over to another connection', async () => {
    const { id } = await newAccount(i, agreementId);
    await i.ok('PUT', `/accounts/${id}/credential`, apiKey());
    const moved = await i.ok<SupplyAccountDto>('PATCH', `/accounts/${id}`, {
      providerId: 'elsewhere',
    });
    expect(moved).toMatchObject({ providerId: 'elsewhere', credentialId: null });
    const active = await activeAccount(i, agreementId);
    expect(
      (await i.fails(409, 'PATCH', `/accounts/${active.id}`, { providerId: 'elsewhere' })).code,
    ).toBe('CONNECTION_IN_USE');
  });
});
