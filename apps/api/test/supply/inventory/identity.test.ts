// D6-D8: one account at the supplier is one MuxAI account, by its key and by its reference.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CREDENTIAL_VAULT_PORT,
  SUPPLY_CAPACITY_PORT,
  type CredentialVaultPort,
  type SupplyAccountDto,
  type SupplyCapacityPort,
  type SupplyImportResultDto,
} from '@muxai/contracts';
import { SupplyIdentityJob } from '../../../src/domains/supply/jobs/inventory/identity.job.ts';
import { IdentityService } from '../../../src/domains/supply/inventory/identity.service.ts';
import {
  activeAccount,
  apiKey,
  approval,
  approved,
  newAccount,
  newAgreement,
  startInventory,
  type Inventory,
} from './harness.ts';

const HOUR = 3_600_000;
const takeOver = { reason: 'the subscription continues here' };

describe('identity at the supplier', () => {
  let i: Inventory;
  let agreementId: string;
  let supplierId: string;
  beforeAll(async () => {
    i = await startInventory();
    ({ id: agreementId, supplierId } = await approved(i));
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const put = (id: string, body: object) => i.ok('PUT', `/accounts/${id}/credential`, body);
  const refusal = async (id: string, body: object) =>
    (await i.fails(409, 'PUT', `/accounts/${id}/credential`, body)).details?.reason;
  const archive = (id: string) =>
    i.ok('POST', `/accounts/${id}/archive`, { reason: 'no longer used' });
  const hold = (scopeId: string) =>
    i.ok<{ id: string }>('POST', '/holds', {
      scope: 'ACCOUNT',
      scopeId,
      detail: 'restricted by the supplier',
    });
  const lift = (id: string) => i.ok('POST', `/holds/${id}/lift`, { reason: 'reviewed' });
  /** Another agreement with the same supplier. */
  const secondAgreement = async () => {
    const { id, version } = await newAgreement(i, {}, supplierId);
    await i.ok('POST', `/agreements/${id}/submit`);
    await i.ok('POST', `/agreements/${id}/approve`, approval(version));
    return id;
  };
  /** An account whose key was stored before fingerprints existed. */
  const older = async (fields: Record<string, string>, extra: object = {}) => {
    const account = await newAccount(i, agreementId);
    const id = randomUUID();
    const vault = i.t.app.get<CredentialVaultPort>(CREDENTIAL_VAULT_PORT);
    await i.t.db.supplyCredential.create({
      data: {
        id,
        supplierId,
        agreementId,
        providerId: account.providerId,
        kind: 'API_KEY',
        encryptedSecret: vault.seal(`supply-credential:${id}`, fields),
        updatedByUserId: i.actor.userId,
      },
    });
    await i.t.db.supplyAccount.update({
      where: { id: account.id },
      data: { credentialId: id, ...extra },
    });
    return account.id;
  };

  it('knows a key after it was removed and after it was replaced', async () => {
    const [first, other] = [await newAccount(i, agreementId), await newAccount(i, agreementId)];
    const elsewhere = await newAccount(i, await secondAgreement());
    const [removed, replaced, current] = [apiKey(), apiKey(), apiKey()];
    await put(first.id, removed);
    await i.ok('DELETE', `/accounts/${first.id}/credential`);
    await put(first.id, replaced);
    await put(first.id, current);
    const known = { code: 'CREDENTIAL_OF_OTHER_ACCOUNT', params: { accountId: first.id } };
    for (const { id } of [other, elsewhere])
      for (const key of [removed, replaced, current]) {
        expect(await refusal(id, key)).toEqual(known);
        // A live account keeps its key, whatever the reason.
        expect(await refusal(id, { ...key, takeOver })).toEqual(known);
      }
    // The same secret under another kind, with spaces around it.
    const { apiKey: secret } = removed.credential.fields;
    const disguised = { kind: 'DOCUMENTED_TOKEN', fields: { accessToken: ` ${secret} ` } };
    expect(await refusal(other.id, { credential: disguised })).toEqual(known);
    // Its own keys are its own.
    for (const key of [removed, replaced, replaced]) await put(first.id, key);

    const rows = await i.t.db.supplyAccountIdentity.findMany({ where: { accountId: first.id } });
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain(secret);
    for (const { value } of rows) expect(i.t.logs()).not.toContain(value);
    await expect(
      i.t.db.supplyAccountIdentity.deleteMany({ where: { accountId: first.id } }),
    ).rejects.toThrow(/keeps its history/);
  });

  it('knows a service account key written another way', async () => {
    const [first, other] = [await newAccount(i, agreementId), await newAccount(i, agreementId)];
    const document = { client_email: 'x@y.invalid', private_key: `KEY\n${randomUUID()}\nEND\n` };
    const body = (serviceAccountKey: string) => ({
      credential: { kind: 'SERVICE_ACCOUNT', fields: { serviceAccountKey } },
    });
    await put(first.id, body(JSON.stringify(document)));
    const again = JSON.stringify({ added: 1, ...document }, null, 2);
    expect(await refusal(other.id, body(again))).toMatchObject({
      code: 'CREDENTIAL_OF_OTHER_ACCOUNT',
    });
  });

  it('gives the key of an archived account to another one only when nothing stands', async () => {
    const providerId = `provider-${randomUUID()}`;
    const old = await activeAccount(i, agreementId, { providerId });
    const next = await newAccount(i, agreementId, { providerId });
    const { credentialId } = old;
    await i.ok('POST', '/quota-definitions', {
      scope: 'ACCOUNT',
      scopeId: old.id,
      unit: 'REQUESTS',
      window: { kind: 'FIXED', seconds: 3600 },
      allowance: '10',
    });
    const capacity = i.t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
    const reserved = await capacity.reserve({
      source: {
        routeId: 'route',
        providerId,
        accountId: old.id,
        poolId: null,
        agreementId,
        supplyType: 'SUBSCRIPTION_CAPACITY',
        costBasis: 'FIXED_CAPACITY',
      },
      requestId: randomUUID(),
      attempt: 1,
      modelId: 'model-a',
      workspaceId: 'workspace',
      estimate: { requests: 1, inputTokens: 1, maxOutputTokens: 1 },
      holdForMs: 60_000,
    });
    if (!reserved.ok) throw new Error(JSON.stringify(reserved));
    await capacity.markDispatched(reserved.reservationId);
    await capacity.settle({
      reservationId: reserved.reservationId,
      reachedProvider: true,
      definitiveError: false,
      usage: null,
    });
    const { id: holdId } = await hold(old.id);
    await archive(old.id);

    const link = (extra: object = {}) =>
      i.operator.request('POST', `/api/admin/supply/accounts/${next.id}/credential/link`, {
        credentialId,
        ...extra,
      });
    const reasonOf = async (extra?: object) => (await link(extra)).json().error.details.reason;
    expect(await reasonOf()).toEqual({
      code: 'CREDENTIAL_OF_ARCHIVED_ACCOUNT',
      params: { accountId: old.id },
    });
    expect(await reasonOf({ takeOver })).toEqual({ code: 'ENFORCEMENT_HOLD' });
    await lift(holdId);
    expect(await reasonOf({ takeOver })).toMatchObject({ code: 'LIMIT_IN_USE' });
    await i.advance(HOUR);
    const secret = { reason: `because of syn_${randomUUID()}` };
    expect((await link({ takeOver: secret })).json().error.code).toBe('SECRET_NOT_ALLOWED');
    expect((await link({ takeOver })).statusCode).toBe(200);

    const audit = await i.t.db.auditLogEntry.findMany({
      where: { targetId: next.id, action: 'supply.credential.taken_over' },
    });
    expect(audit.map((entry) => entry.metadata)).toEqual([
      { from: [old.id], reason: takeOver.reason },
    ]);
    // From here on it is the key of the new account.
    const key = {
      credential: { kind: 'API_KEY', fields: await i.directory.credentialsOf(next.id) },
    };
    const third = await newAccount(i, agreementId, { providerId });
    expect(await refusal(third.id, { ...key, takeOver })).toEqual({
      code: 'CREDENTIAL_OF_OTHER_ACCOUNT',
      params: { accountId: next.id },
    });
    await put(next.id, apiKey());
    await put(next.id, key);
  });

  it('lets one of two accounts have a key that both ask for at once', async () => {
    const accounts = [await newAccount(i, agreementId), await newAccount(i, agreementId)];
    const key = apiKey();
    const answers = await Promise.all(
      accounts.map(({ id }) =>
        i.operator.request('PUT', `/api/admin/supply/accounts/${id}/credential`, key),
      ),
    );
    expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 409]);
  });

  it('compares with keys stored before there were fingerprints', async () => {
    const [stored, destroyed] = [apiKey(), apiKey()];
    const first = await older(stored.credential.fields);
    const second = await older(destroyed.credential.fields);
    const other = await newAccount(i, agreementId);
    const known = (accountId: string) => ({
      code: 'CREDENTIAL_OF_OTHER_ACCOUNT',
      params: { accountId },
    });
    await i.ok('DELETE', `/accounts/${second}/credential`);
    expect(await refusal(other.id, destroyed)).toEqual(known(second));
    expect(await refusal(other.id, stored)).toEqual(known(first));
  });

  it('reports an existing pair and refuses to enable either', async () => {
    const { fields } = apiKey().credential;
    const pair = [await older(fields), await older(fields)].sort();
    const difference = {
      subject: `accounts ${pair.join(', ')}`,
      expected: 'one account per supplier key',
      actual: '2 accounts',
    };
    const identity = i.t.app.get(IdentityService);
    expect(await identity.check()).toContainEqual(difference);
    const result = await i.t.app.get(SupplyIdentityJob).run();
    expect(result.duplicates).toBeGreaterThanOrEqual(1);
    expect(i.t.logs()).toContain(difference.subject);
    expect(i.t.logs()).not.toContain(fields.apiKey);

    const [first = '', second = ''] = pair;
    await i.t.db.supplyAccount.updateMany({
      where: { id: { in: pair } },
      data: { state: 'READY' },
    });
    for (const id of pair) {
      await i.ok('POST', `/accounts/${id}/terms`, {
        startsAt: i.at(-HOUR),
        endsAt: i.at(100 * HOUR),
        purchasedAt: i.at(-HOUR),
        currency: 'USD',
        price: '1',
      });
      await i.ok('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'was serving' });
    }
    const enable = (id: string) => [`/accounts/${id}/routing`, { enabled: true }] as const;
    for (const [id, accountId] of [
      [first, second],
      [second, first],
    ] as const)
      expect((await i.fails(409, 'POST', ...enable(id))).details).toEqual({
        action: 'enable_routing',
        reason: { code: 'CREDENTIAL_OF_OTHER_ACCOUNT', params: { accountId } },
      });
    // The operator decides; the rest follows.
    await archive(second);
    await i.ok('POST', ...enable(first));
    expect(await identity.check()).not.toContainEqual(difference);
  });

  it('reports a live account whose key cannot be read, by its ID only', async () => {
    const { fields } = apiKey().credential;
    const id = await older(fields);
    const { credentialId } = await i.ok<SupplyAccountDto>('GET', `/accounts/${id}`);
    const where = { id: credentialId ?? '' };
    const { encryptedSecret } = await i.t.db.supplyCredential.findUniqueOrThrow({ where });
    const difference = {
      subject: `account ${id}`,
      expected: 'a readable credential',
      actual: 'unreadable',
    };
    const identity = i.t.app.get(IdentityService);
    expect(await identity.check()).not.toContainEqual(difference);
    const broken = Uint8Array.from(encryptedSecret);
    broken[broken.length - 1]! ^= 1;
    await i.t.db.supplyCredential.update({ where, data: { encryptedSecret: broken } });
    try {
      expect(await identity.check()).toContainEqual(difference);
      await archive(id);
      expect(await identity.check()).not.toContainEqual(difference);
    } finally {
      // The key rotation suite reads every credential in this database.
      await i.t.db.supplyCredential.update({ where, data: { encryptedSecret } });
    }
  });

  it('takes one reference of a supplier for one account, whatever the agreement', async () => {
    const other = await secondAgreement();
    const supplierAccountReference = `acct-${randomUUID().slice(0, 8)}`;
    const first = await newAccount(i, agreementId, { supplierAccountReference });
    const body = (reference = supplierAccountReference, extra: object = {}) => ({
      displayName: 'Again',
      agreementId: other,
      providerId: 'provider-x',
      supplyType: 'SUBSCRIPTION_CAPACITY',
      supplierAccountReference: reference,
      ...extra,
    });
    const taken = {
      code: 'REFERENCE_TAKEN',
      details: { field: 'supplierAccountReference', accountId: first.id },
    };
    expect(await i.fails(409, 'POST', '/accounts', body())).toMatchObject(taken);
    expect(
      await i.fails(409, 'POST', '/accounts', body(` ${supplierAccountReference} `)),
    ).toMatchObject(taken);
    const second = await newAccount(i, other);
    const change = { supplierAccountReference };
    expect(await i.fails(409, 'PATCH', `/accounts/${second.id}`, change)).toMatchObject(taken);
    const csv = [
      'supplierAccountReference,displayName,agreementId,providerId,supplyType',
      `${supplierAccountReference},Row,${other},provider-x,SUBSCRIPTION_CAPACITY`,
    ].join('\n');
    const imported = await i.ok<SupplyImportResultDto>('POST', '/accounts/import', {
      csv,
      dryRun: false,
    });
    expect(imported.rows).toMatchObject([
      {
        ok: false,
        code: 'REFERENCE_TAKEN',
        field: 'supplierAccountReference',
        accountId: first.id,
      },
    ]);
    // Another supplier may use the same text.
    const strange = await approved(i);
    await newAccount(i, strange.id, change);

    // Giving the reference up, or archiving, does not free it while the account is held.
    const { id: holdId } = await hold(first.id);
    await i.ok('PATCH', `/accounts/${first.id}`, { supplierAccountReference: null });
    const standing = { details: { action: 'create', reason: { code: 'ENFORCEMENT_HOLD' } } };
    expect(await i.fails(409, 'POST', '/accounts', body())).toMatchObject(standing);
    await i.ok('PATCH', `/accounts/${first.id}`, change);
    await archive(first.id);
    expect(await i.fails(409, 'POST', '/accounts', body())).toMatchObject(standing);
    await lift(holdId);
    await i.ok<SupplyAccountDto>('POST', '/accounts', body());
  });

  it('finds the same reference twice in one file, also in a dry run', async () => {
    const other = await secondAgreement();
    const row = (agreement: string) =>
      `ref-twice,Row,${agreement},provider-x,SUBSCRIPTION_CAPACITY`;
    const csv = [
      'supplierAccountReference,displayName,agreementId,providerId,supplyType',
      row(agreementId),
      row(other),
    ].join('\n');
    const result = await i.ok<SupplyImportResultDto>('POST', '/accounts/import', {
      csv,
      dryRun: true,
    });
    expect(result.rows).toMatchObject([{ ok: true }, { ok: false, code: 'DUPLICATE_ROW' }]);
  });
});
