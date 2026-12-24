// D6-D8: one account at the supplier is one MuxAI account, by its key and by its reference.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

/** With the code: a conflict that the database had to end is no answer to the question. */
function outcome(res: Awaited<ReturnType<Inventory['operator']['request']>>): string {
  const { error } = res.json<{
    error?: { code: string; details?: { reason?: { code: string } } };
  }>();
  return [res.statusCode, error?.details?.reason?.code ?? error?.code].filter(Boolean).join(' ');
}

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

  it('tells another area whether a key is or was one of ours, and names no account', async () => {
    const first = apiKey().credential;
    const second = apiKey().credential;
    const { id } = await newAccount(i, agreementId);
    await put(id, { credential: first });
    await put(id, { credential: second });
    const known = (credentials: Record<string, string>) =>
      i.directory.credentialInInventory(credentials);
    const written: string[] = [];
    const capture = (stream: NodeJS.WriteStream) =>
      vi.spyOn(stream, 'write').mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
    const spies = [capture(process.stdout), capture(process.stderr)];
    const answers = [
      await known({ apiKey: second.fields.apiKey }),
      await known({ apiKey: first.fields.apiKey }),
      // Whatever the other area calls the field, and beside other fields.
      await known({ region: 'eu-west-1', secretAccessKey: ` ${first.fields.apiKey}\n` }),
      await known({ apiKey: apiKey().credential.fields.apiKey }),
      await known({ apiKey: ' ' }),
      await known({}),
    ];
    for (const spy of spies) spy.mockRestore();
    expect(answers).toEqual([true, true, true, false, false, false]);
    expect(written.join('')).not.toContain(id);

    await i.ok('DELETE', `/accounts/${id}/credential`);
    await archive(id);
    expect(await known({ apiKey: second.fields.apiKey })).toBe(true);
    // In the transaction of the caller, on its connection.
    const inside = await i.t.db.$transaction((tx) =>
      i.directory.credentialInInventory({ apiKey: second.fields.apiKey }, { transaction: tx }),
    );
    expect(inside).toBe(true);

    const document = JSON.stringify({
      client_email: 'a@b.test',
      private_key: `K1\n${randomUUID()}`,
    });
    const service = await newAccount(i, agreementId);
    await put(service.id, {
      credential: { kind: 'SERVICE_ACCOUNT', fields: { serviceAccountKey: document } },
    });
    const pretty = JSON.stringify(JSON.parse(document), null, 2);
    expect(await known({ serviceAccountJson: pretty })).toBe(true);
  });

  it('lets one of two accounts have a key that both ask for at once', async () => {
    const accounts = [await newAccount(i, agreementId), await newAccount(i, agreementId)];
    const key = apiKey();
    const answers = await Promise.all(
      accounts.map(({ id }) =>
        i.operator.request('PUT', `/api/admin/supply/accounts/${id}/credential`, key),
      ),
    );
    expect(answers.map(outcome).sort()).toEqual(['200', '409 CREDENTIAL_OF_OTHER_ACCOUNT']);
  });

  it('stores nothing while a key under Providers cannot be read', async () => {
    const { id } = await newAccount(i, agreementId);
    const kept = apiKey();
    await put(id, kept);
    const before = await i.t.db.supplyAccount.findUniqueOrThrow({ where: { id } });
    const provider = await i.t.db.gatewayProvider.create({
      data: {
        kind: 'openai_compatible',
        name: `Unreadable ${randomUUID()}`,
        baseUrl: 'https://metered.example/v1',
        encryptedCredentials: Uint8Array.from([1, 2, 3]),
      },
    });
    try {
      const key = apiKey();
      const { apiKey: secret } = key.credential.fields;
      const refused = await i.fails(503, 'PUT', `/accounts/${id}/credential`, key);
      expect(refused.code).toBe('PROVIDER_CREDENTIALS_UNREADABLE');
      expect(JSON.stringify(refused)).not.toContain(secret);
      expect(await i.t.db.supplyAccount.findUniqueOrThrow({ where: { id } })).toEqual(before);
      expect(await i.directory.credentialsOf(id)).toEqual(kept.credential.fields);
      expect(await i.directory.credentialInInventory({ apiKey: secret })).toBe(false);
    } finally {
      await i.t.db.gatewayProvider.delete({ where: { id: provider.id } });
    }
  });

  describe('a key of an ordinary provider', () => {
    /** Answers for the gateway: what it compares is its own business. */
    let ordinary: Set<string>;
    let asked: { credentials: object; transaction?: unknown }[];
    let port: object | undefined;
    const identity = () => i.t.app.get(IdentityService);
    let own: PropertyDescriptor | undefined;
    beforeAll(() => {
      own = Object.getOwnPropertyDescriptor(identity(), 'providerCredentials');
      Object.assign(identity(), { providerCredentials: () => port });
    });
    afterAll(() => {
      if (own) Object.defineProperty(identity(), 'providerCredentials', own);
      else Reflect.deleteProperty(identity(), 'providerCredentials');
    });
    beforeEach(() => {
      ordinary = new Set();
      asked = [];
      port = {
        credentialInProviders: (
          credentials: Record<string, string>,
          options?: { transaction?: unknown },
        ) => {
          asked.push({ credentials, transaction: options?.transaction });
          return Promise.resolve(Object.values(credentials).some((value) => ordinary.has(value)));
        },
      };
    });
    const known = { code: 'CREDENTIAL_OF_PROVIDER' };

    it('is not stored, replaced or linked, and leaves nothing behind', async () => {
      const { id } = await newAccount(i, agreementId);
      const [kept, key] = [apiKey(), apiKey()];
      await put(id, kept);
      ordinary.add(key.credential.fields.apiKey);
      expect(await refusal(id, key)).toEqual(known);
      expect(await i.directory.credentialsOf(id)).toEqual(kept.credential.fields);
      // Refused is not known: it can still be entered where it belongs.
      expect(await i.directory.credentialInInventory(key.credential.fields)).toBe(false);
      expect(asked.at(-1)?.transaction).toBeDefined();

      const { credentialId, providerId } = await i.ok<SupplyAccountDto>('GET', `/accounts/${id}`);
      await archive(id);
      const next = await newAccount(i, agreementId, { providerId });
      ordinary.add(kept.credential.fields.apiKey);
      const link = { credentialId, takeOver };
      expect(
        (await i.fails(409, 'POST', `/accounts/${next.id}/credential/link`, link)).details?.reason,
      ).toEqual(known);
    });

    it('is asked for by its secret, not by the name of its client', async () => {
      const { id } = await newAccount(i, agreementId);
      const fields = { clientId: `client-${randomUUID()}`, clientSecret: `s-${randomUUID()}` };
      await put(id, { credential: { kind: 'OAUTH_CLIENT', fields } });
      expect(asked.map(({ credentials }) => credentials)).toEqual([
        { clientSecret: fields.clientSecret },
      ]);
    });

    it('is waited for while the other side stores it', async () => {
      const { id } = await newAccount(i, agreementId);
      const key = apiKey();
      let answer: Promise<unknown> | undefined;
      await i.t.db.$transaction(async (tx) => {
        const { fields } = key.credential;
        expect(await i.directory.credentialInInventory(fields, { transaction: tx })).toBe(false);
        const locks = await tx.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()`;
        // Of the comparison and of the value.
        expect(locks[0]?.n).toBe(2);
        answer = refusal(id, key);
        await new Promise((done) => setTimeout(done, 200));
        expect(asked).toEqual([]);
        ordinary.add(fields.apiKey);
      });
      expect(await answer).toEqual(known);
    });

    it('cannot be excluded without the gateway, so nothing is stored', async () => {
      port = undefined;
      const { id } = await newAccount(i, agreementId);
      expect(await i.fails(503, 'PUT', `/accounts/${id}/credential`, apiKey())).toMatchObject({
        code: 'supply_port_unavailable',
        details: { port: 'ProviderCredentialPort' },
      });
      expect((await i.ok<SupplyAccountDto>('GET', `/accounts/${id}`)).credentialId).toBeNull();
    });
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

    // Giving the reference up does not free it, and archiving does not while the account is held.
    const { id: holdId } = await hold(first.id);
    await i.ok('PATCH', `/accounts/${first.id}`, { supplierAccountReference: null });
    const standing = { details: { action: 'create', reason: { code: 'ENFORCEMENT_HOLD' } } };
    expect(await i.fails(409, 'POST', '/accounts', body())).toMatchObject(taken);
    await i.ok('PATCH', `/accounts/${first.id}`, change);
    await archive(first.id);
    expect(await i.fails(409, 'POST', '/accounts', body())).toMatchObject(standing);
    await lift(holdId);
    await i.ok<SupplyAccountDto>('POST', '/accounts', body());
  });

  it('knows a reference in every spelling, and keeps it as it was entered', async () => {
    const id = randomUUID().slice(0, 8);
    const entered = `Org  ${id} \u00c5`;
    const { id: accountId } = await newAccount(i, agreementId, {
      supplierAccountReference: entered,
    });
    expect(
      (await i.ok<SupplyAccountDto>('GET', `/accounts/${accountId}`)).supplierAccountReference,
    ).toBe(entered);
    const other = await secondAgreement();
    const create = (agreement: string, supplierAccountReference: string) => ({
      displayName: 'Again',
      agreementId: agreement,
      providerId: 'provider-x',
      supplyType: 'SUBSCRIPTION_CAPACITY',
      supplierAccountReference,
    });
    const invisible = '\u200b\u200c\u200d\u2060\ufeff\u00ad\u200e\u200f\u202e\u2066\u0007\u034f';
    for (const spelled of [
      `org ${id} \u00e5`,
      `ORG ${id.toUpperCase()} A\u030a`,
      `\u00a0Org\t\u3000${id}\n\u212b `,
      `\uff2f\uff52\uff47 ${id} \u00c5`,
      `Org ${[...id].join(invisible)} ${invisible}\u00c5`,
    ])
      for (const agreement of [agreementId, other])
        expect(
          await i.fails(409, 'POST', '/accounts', create(agreement, spelled)),
          JSON.stringify(spelled),
        ).toMatchObject({ code: 'REFERENCE_TAKEN', details: { accountId } });
    // Its own reference written another way is no change of it, and so not a former one.
    const respelled = { supplierAccountReference: `ORG ${id} \u00c5` };
    await i.ok('PATCH', `/accounts/${accountId}`, respelled);
    expect(await i.t.db.supplyAccountIdentity.count({ where: { accountId } })).toBe(0);
    // Nothing that can be seen is nothing.
    const blank = await newAccount(i, agreementId, { supplierAccountReference: invisible });
    expect(blank.supplierAccountReference).toBeNull();
    const row = (reference: string) =>
      `${reference},Row,${agreementId},provider-x,SUBSCRIPTION_CAPACITY`;
    const csv = [
      'supplierAccountReference,displayName,agreementId,providerId,supplyType',
      row(`org ${id} \u00e5`),
      row(`new ${id}`),
      row(` New\u200b  ${id} `),
      row('\u200b'),
    ].join('\n');
    const load = async (dryRun: boolean) =>
      (await i.ok<SupplyImportResultDto>('POST', '/accounts/import', { csv, dryRun })).rows;
    const [known, created, ...bad] = [
      { ok: true, code: 'ALREADY_EXISTS', id: accountId },
      { ok: true },
      { ok: false, code: 'DUPLICATE_ROW' },
      { ok: false, code: 'VALIDATION_ERROR', field: 'supplierAccountReference' },
    ];
    for (const dryRun of [true, false])
      expect(await load(dryRun)).toMatchObject([known, created, ...bad]);
    expect(await load(false)).toMatchObject([known, { ok: true, code: 'ALREADY_EXISTS' }, ...bad]);
  });

  it('lets one of two new accounts have a reference that both ask for at once', async () => {
    const reference = `both-${randomUUID().slice(0, 8)}`;
    const agreements = [agreementId, await secondAgreement(), await secondAgreement()];
    const answers = await Promise.all(
      agreements.map((agreement, n) =>
        i.operator.request('POST', '/api/admin/supply/accounts', {
          displayName: 'At once',
          agreementId: agreement,
          providerId: 'provider-x',
          supplyType: 'SUBSCRIPTION_CAPACITY',
          supplierAccountReference: n === 1 ? reference.toUpperCase() : reference,
        }),
      ),
    );
    expect(answers.map(outcome).sort()).toEqual([
      '201',
      '409 REFERENCE_TAKEN',
      '409 REFERENCE_TAKEN',
    ]);
  });

  it('lets one of two operators give their account a reference, whoever is first', async () => {
    const agreements = [agreementId, await secondAgreement()];
    for (let round = 0; round < 5; round += 1) {
      const pair = await Promise.all(agreements.map((agreement) => newAccount(i, agreement)));
      const supplierAccountReference = `pair-${randomUUID()}`;
      const answers = await Promise.all(
        pair.map(({ id }) =>
          i.operator.request('PATCH', `/api/admin/supply/accounts/${id}`, {
            supplierAccountReference,
          }),
        ),
      );
      expect(answers.map(outcome).sort()).toEqual(['200', '409 REFERENCE_TAKEN']);
    }
  });

  it('imports each reference once when two files have them in opposite order', async () => {
    const references = Array.from({ length: 8 }, () => `file-${randomUUID().slice(0, 8)}`);
    const files = [
      { agreement: agreementId, own: references },
      { agreement: await secondAgreement(), own: references.toReversed() },
    ];
    const results = await Promise.all(
      files.map(({ agreement, own }) =>
        i.ok<SupplyImportResultDto>('POST', '/accounts/import', {
          csv: [
            'supplierAccountReference,displayName,agreementId,providerId,supplyType',
            ...own.map((ref) => `${ref},Row,${agreement},provider-x,SUBSCRIPTION_CAPACITY`),
          ].join('\n'),
          dryRun: false,
        }),
      ),
    );
    const rows = results.flatMap((result) => result.rows);
    expect(rows.filter(({ ok }) => ok)).toHaveLength(references.length);
    expect(rows.flatMap(({ ok, code }) => (ok ? [] : [code]))).toEqual(
      references.map(() => 'REFERENCE_TAKEN'),
    );
  });

  it('stores different keys of different suppliers at once, beside keys under Providers', async () => {
    const strange = await approved(i);
    const accounts = await Promise.all(
      [agreementId, strange.id].flatMap((agreement) => [
        newAccount(i, agreement),
        newAccount(i, agreement),
      ]),
    );
    const providers = await Promise.all(
      [0, 1].map(() =>
        i.t.db.gatewayProvider.create({
          data: {
            kind: 'openai_compatible',
            name: `Beside ${randomUUID()}`,
            baseUrl: 'https://metered.example/v1',
          },
        }),
      ),
    );
    for (let round = 0; round < 5; round += 1) {
      const answers = await Promise.all([
        ...accounts.map(({ id }) =>
          i.operator.request('PUT', `/api/admin/supply/accounts/${id}/credential`, {
            credential: {
              kind: 'OAUTH_CLIENT',
              fields: { clientId: 'the-same-client', clientSecret: `s-${randomUUID()}` },
            },
          }),
        ),
        ...providers.map(({ id }) =>
          i.operator.request('PUT', `/api/admin/providers/${id}/credentials`, {
            credentials: { apiKey: `k-${randomUUID()}` },
          }),
        ),
      ]);
      expect(answers.map(outcome)).toEqual(answers.map(() => '200'));
    }
  });

  it('keeps a former reference with its account until that is archived', async () => {
    const [first, second] = [randomUUID(), randomUUID()].map((id) => ({
      supplierAccountReference: `former-${id}`,
    }));
    const { id } = await newAccount(i, agreementId, first);
    const other = await newAccount(i, agreementId);
    const take = `/accounts/${other.id}`;
    await i.ok('PATCH', `/accounts/${id}`, second);
    expect(await i.fails(409, 'PATCH', take, first)).toMatchObject({
      code: 'REFERENCE_TAKEN',
      details: { accountId: id },
    });
    // Its own former reference it may have back.
    await i.ok('PATCH', `/accounts/${id}`, first);
    await i.ok('PATCH', `/accounts/${id}`, second);
    await archive(id);
    await i.ok('PATCH', take, first);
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
