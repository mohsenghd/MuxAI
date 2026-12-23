import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CREDENTIAL_VAULT_PORT,
  type CredentialVaultPort,
  type SupplyAccountDto,
  type SupplyCredentialDto,
} from '@muxai/contracts';
import {
  activeAccount,
  apiKey,
  approved,
  BASE,
  newAccount,
  startInventory,
  type Inventory,
} from './harness.ts';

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
    await i.t.db.supplyCredential.update({
      where: { id: await idOf(b.id) },
      data: { encryptedSecret: source.encryptedSecret },
    });
    await expect(i.directory.credentialsOf(b.id)).rejects.toThrow('could not be decrypted');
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
      credential: { kind: 'DOCUMENTED_TOKEN', fields: { accessToken: 'QUJDsidREVGR0hJSktMTU4==' } },
    });
  });

  it('shares a credential inside one agreement and connection only', async () => {
    const providerId = `provider-${randomUUID()}`;
    const first = await activeAccount(i, agreementId, { providerId });
    const second = await newAccount(i, agreementId, { providerId });
    const link = (id: string, credentialId: string | null) =>
      i.operator.request('POST', `${BASE}/accounts/${id}/credential/link`, {
        credentialId: credentialId ?? '',
      });
    expect((await link(second.id, first.credentialId)).statusCode).toBe(200);
    for (const stranger of [
      await newAccount(i, agreementId),
      await newAccount(i, (await approved(i)).id, { providerId }),
    ])
      expect((await link(stranger.id, first.credentialId)).statusCode).toBe(409);

    const change = apiKey();
    expect((await i.fails(409, 'PUT', `/accounts/${second.id}/credential`, change)).code).toBe(
      'CREDENTIAL_SHARED',
    );
    await i.ok('PUT', `/accounts/${second.id}/credential`, { ...change, replaceShared: true });
    expect(await i.directory.credentialsOf(first.id)).toEqual(change.credential.fields);
    expect((await get(first.id)).lastVerificationOk).toBeNull();

    await i.ok('DELETE', `/accounts/${second.id}/credential`);
    expect(await i.directory.credentialsOf(first.id)).toEqual(change.credential.fields);
    await i.ok('DELETE', `/accounts/${first.id}/credential`);
    expect(await i.t.db.supplyCredential.count({ where: { id: first.credentialId ?? '' } })).toBe(
      0,
    );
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
