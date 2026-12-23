// One supplier account is one MuxAI account. Whether a second one is refused at the door or never
// chosen, the supplier must not see a request, and a refusal must leave nothing behind.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CREDENTIAL_VAULT_PORT } from '@muxai/contracts';
import type { CredentialVaultPort, SupplyImportResultDto } from '@muxai/contracts';
import { KeyRotationService } from '../../../src/domains/identity/keys/key-rotation.service.ts';
import { SupplyIdentityJob } from '../../../src/domains/supply/jobs/inventory/identity.job.ts';
import { createUser, login, startTestApp } from '../../identity/helpers.ts';
import type { SessionClient, TestApp } from '../../identity/helpers.ts';
import { listRoutes } from '../../isolation/route-map.ts';
import { original, registerAgain, type Attempt, type Original } from './same-key.ts';
import { at, supplierName, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
/** Another API process on the same database. */
let other: TestApp;
let elsewhere: SessionClient;
beforeAll(async () => {
  w = await World.start();
  other = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: w.supplier.url } });
  elsewhere = await login(other, await createUser(other, { isPlatformOperator: true }));
  customer = await w.customer();
});
afterEach(async () => {
  await w.retireAll();
});
afterAll(async () => {
  await other.app.close();
  await w.stop();
});

const hold = (scopeId: string) =>
  w.ok('POST', '/holds', { scope: 'ACCOUNT', scopeId, detail: 'the supplier called' });
const known = (supplierAccountReference: string) =>
  w.t.db.supplyAccount.count({ where: { supplierAccountReference } });
const otherAgreement = async () => w.agreement(await w.supplierId());

async function expectStopped(first: Original, { accountId, refusal }: Attempt): Promise<void> {
  if (refusal) {
    expect(refusal).toEqual({ status: 409, code: expect.stringMatching(/^[A-Z][A-Z_]+$/) });
    if (accountId) {
      const row = await w.t.db.supplyAccount.findUniqueOrThrow({
        where: { id: accountId },
        include: { credential: true },
      });
      expect(row.credential?.last4 ?? null).not.toBe(first.key.slice(-4));
    }
  }
  const { statusCode } = await w.chat(customer);
  expect([statusCode, await w.accepted([first.id])]).toEqual([503, 0]);
}

/** What happened to the first account before its key was tried elsewhere. */
const FATES: Record<string, (id: string) => Promise<unknown>> = {
  live: async () => undefined,
  archived: (id) => w.ok('POST', `/accounts/${id}/archive`, { reason: 'start afresh' }),
  'without its key': (id) => w.ok('DELETE', `/accounts/${id}/credential`),
  'with another key': (id) =>
    w.ok('PUT', `/accounts/${id}/credential`, {
      credential: {
        kind: 'API_KEY',
        fields: { apiKey: `syn_nobody_${randomUUID().replaceAll('-', '')}` },
      },
    }),
};
const attacks = (['set', 'replace'] as const).flatMap((way) =>
  Object.keys(FATES).map((fate) => [way, fate] as const),
);

it.each(attacks)('%s the key of a held account that is %s', async (way, fate) => {
  const first = await original(w, customer);
  await hold(first.id);
  await FATES[fate]!(first.id);
  await expectStopped(first, await registerAgain(w, first, await otherAgreement(), { way }));
});

const sharings = (['set', 'replace', 'link'] as const).flatMap((way) =>
  (['the same', 'another'] as const).map((agreement) => [way, agreement] as const),
);

it.each(sharings)(
  '%s the key of an account in service under %s agreement, which is held afterwards',
  async (way, agreement) => {
    const first = await original(w, customer);
    const under = agreement === 'another' ? await otherAgreement() : first.agreementId;
    const second = await registerAgain(w, first, under, { way });
    await hold(first.id);
    await expectStopped(first, second);
  },
);

it('two accounts with the same key do not have twice its limit', async () => {
  const first = await original(w, customer, [{ allowance: '2' }]);
  await registerAgain(w, first, first.agreementId, { account: { maxConcurrency: 5 } });
  for (let i = 0; i < 5; i += 1) await w.chat(customer);
  expect(await w.accepted([first.id])).toBe(2);
});

describe('the reference of a held supplier account in another agreement', () => {
  /** The supplier gave the same account a second key. */
  async function second() {
    const first = await original(w, customer);
    const supplierAccountReference = `acct-${first.id}`;
    await w.ok('PATCH', `/accounts/${first.id}`, { supplierAccountReference });
    await hold(first.id);
    const secret = randomUUID().replaceAll('-', '');
    await w.control.accounts({ accounts: [{ id: supplierName(first.id), secret }] });
    const key = `syn_${supplierName(first.id)}_${secret}`;
    const agreementId = await w.agreement(first.supplierId);
    return { first: { ...first, key }, agreementId, supplierAccountReference };
  }
  it('created, whether the first one is live or archived', async () => {
    for (const fate of ['live', 'archived']) {
      const { first, agreementId, supplierAccountReference } = await second();
      await FATES[fate]!(first.id);
      const account = { supplierAccountReference };
      const attempt = await registerAgain(w, first, agreementId, { account });
      await expectStopped(first, attempt);
      if (attempt.accountId === null) expect(await known(supplierAccountReference)).toBe(1);
      await w.retireAll();
    }
  });

  it('given to an account that exists already', async () => {
    const { first, agreementId, supplierAccountReference } = await second();
    const attempt = await registerAgain(w, first, agreementId);
    const res = await w.raw('PATCH', `/accounts/${attempt.accountId}`, {
      supplierAccountReference,
    });
    if (res.statusCode >= 300) {
      // Nobody can know that two references and two keys are one account. MuxAI knows only what
      // it is told, and it was told: the operator has seen the refusal.
      expect(res.statusCode).toBe(409);
      expect(await known(supplierAccountReference)).toBe(1);
    } else await expectStopped(first, attempt);
  });

  it('imported from a file', async () => {
    const { first, agreementId, supplierAccountReference } = await second();
    const columns = {
      supplierAccountReference,
      displayName: 'imported',
      agreementId,
      providerId: w.providerId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      termStartsAt: at(-1),
      termEndsAt: at(29),
      purchasedAt: at(-1),
      currency: 'USD',
      price: '20',
    };
    const csv = `${Object.keys(columns).join()}\n${Object.values(columns).join()}\n`;
    const expenses = await w.t.db.supplyExpense.count();
    const result = await w.ok<SupplyImportResultDto>('POST', '/accounts/import', {
      csv,
      dryRun: false,
    });
    expect(result).toMatchObject({ created: 0, failed: 1 });
    expect(await known(supplierAccountReference)).toBe(1);
    expect(await w.t.db.supplyExpense.count()).toBe(expenses);
    await expectStopped(first, { accountId: null, refusal: null });
  });
});

const credential = (apiKey: string) => ({ credential: { kind: 'API_KEY', fields: { apiKey } } });
const bare = async (agreementId: string, extra: object = {}) =>
  w.ok('POST', '/accounts', {
    displayName: `Bare ${randomUUID()}`,
    agreementId,
    providerId: w.providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
    ...extra,
  });
const statusesOf = (answers: { statusCode: number }[]) =>
  answers.map((res) => (res.statusCode < 300 ? 'taken' : res.statusCode)).sort();

describe('two processes at the same instant', () => {
  it('one key goes to one account, fifteen times', async () => {
    const agreementId = await otherAgreement();
    for (let run = 0; run < 15; run += 1) {
      const body = credential(`syn_race${run}_${randomUUID().replaceAll('-', '')}`);
      const ids = await Promise.all(Array.from({ length: 4 }, () => bare(agreementId)));
      const answers = await Promise.all(
        ids.map(({ id }, i) =>
          (i % 2 ? elsewhere : w.operator).request(
            'PUT',
            `/api/admin/supply/accounts/${id}/credential`,
            body,
          ),
        ),
      );
      expect(statusesOf(answers), `run ${run}`).toEqual([409, 409, 409, 'taken']);
      expect(
        await w.t.db.supplyAccount.count({
          where: { id: { in: ids.map(({ id }) => id) }, credentialId: { not: null } },
        }),
      ).toBe(1);
    }
  });

  it('one reference goes to one account, fifteen times', async () => {
    const supplierId = await w.supplierId();
    const agreements = [await w.agreement(supplierId), await w.agreement(supplierId)];
    for (let run = 0; run < 15; run += 1) {
      const supplierAccountReference = `race-${randomUUID()}`;
      const given = await bare(agreements[0]!);
      const answers = await Promise.all([
        ...agreements.map((agreementId, i) =>
          (i % 2 ? elsewhere : w.operator).request('POST', '/api/admin/supply/accounts', {
            displayName: 'Race',
            agreementId,
            providerId: w.providerId,
            supplyType: 'SUBSCRIPTION_CAPACITY',
            supplierAccountReference,
          }),
        ),
        elsewhere.request('PATCH', `/api/admin/supply/accounts/${given.id}`, {
          supplierAccountReference,
        }),
      ]);
      expect(statusesOf(answers), `run ${run}`).toEqual([409, 409, 'taken']);
      expect(await known(supplierAccountReference)).toBe(1);
    }
  });
});

describe('the same key, written another way', () => {
  const ways: [string, (key: string) => string][] = [
    ['space in front', (key) => ` ${key}`],
    ['a line end', (key) => `${key}\r\n`],
    ['tabs', (key) => `\t${key}\t`],
    ['a no-break space', (key) => `${key}\u00a0`],
    ['a byte order mark', (key) => `\ufeff${key}`],
    ['a zero-width space', (key) => `${key}\u200b`],
    ['capitals', (key) => key.toUpperCase()],
    ['Bearer', (key) => `Bearer ${key}`],
    ['the whole header', (key) => `Authorization: Bearer ${key}`],
    ['quotes', (key) => `"${key}"`],
    ['a space inside', (key) => `${key.slice(0, 8)} ${key.slice(8)}`],
  ];
  it.each(ways)('%s', async (_, write) => {
    const first = await original(w, customer);
    await hold(first.id);
    // Refused, or it is no key at all to the supplier: either way nothing is accepted.
    await registerAgain(w, { ...first, key: write(first.key) }, await otherAgreement());
    for (let i = 0; i < 3; i += 1) {
      expect((await w.chat(customer)).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(await w.accepted([first.id])).toBe(0);
  });
});

/** Everything that could tell what the identity of an account is computed from, or the result. */
async function fingerprints(accountId: string): Promise<string[]> {
  const vault = w.t.app.get<CredentialVaultPort>(CREDENTIAL_VAULT_PORT);
  const rows = await w.t.db.supplyAccountIdentity.findMany({
    where: { accountId, kind: 'CREDENTIAL' },
  });
  expect(rows.length).toBeGreaterThan(0);
  const keys = await w.t.db.supplyIdentityKey.findMany();
  expect(keys).toHaveLength(1);
  return [
    ...rows.map((row) => row.value),
    ...keys.flatMap((row) => {
      const { key = '' } = vault.open(`supply-identity-key:${row.id}`, row.encryptedKey);
      const bytes = Buffer.from(key, 'base64');
      const sealed = Buffer.from(row.encryptedKey);
      return [key, bytes.toString('hex'), sealed.toString('hex'), sealed.toString('base64')];
    }),
  ];
}

it('neither the fingerprint nor its key is in an answer, an export, a log line or an audit entry', async () => {
  const first = await original(w, customer);
  const answers: string[] = [];
  const second = await bare(await otherAgreement());
  const attempt = await w.raw('PUT', `/accounts/${second.id}/credential`, credential(first.key));
  expect(attempt.statusCode).toBe(409);
  answers.push(attempt.body);
  const secrets = await fingerprints(first.id);
  await w.t.app.get(SupplyIdentityJob).run();
  let read = 0;
  for (const { path } of listRoutes(w.t).filter(
    (r) => r.method === 'GET' && r.access === 'operator',
  )) {
    const id = path.split('/')[4] === 'accounts' ? first.id : first.agreementId;
    const res = await w.operator.request('GET', path.replace(/:\w+/g, id));
    if (res.statusCode === 200) read += 1;
    answers.push(`${path} ${JSON.stringify(res.headers)}${res.body}`);
  }
  expect(read).toBeGreaterThan(30);
  const audit = await w.t.db.$queryRaw<{ text: string }[]>`SELECT a::text AS text FROM audit_log a`;
  expect(audit.length).toBeGreaterThan(10);
  const logs = w.t.logs();
  expect(logs.length).toBeGreaterThan(0);
  const places = [...answers, ...audit.map((row) => row.text), logs];
  expect(places.filter((text) => secrets.some((secret) => text.includes(secret)))).toEqual([]);
}, 30_000);

it('the history of an account cannot be rewritten', async () => {
  const first = await original(w, customer);
  const where = { accountId: first.id };
  await expect(w.t.db.supplyAccountIdentity.deleteMany({ where })).rejects.toThrow();
  await expect(
    w.t.db.supplyAccountIdentity.updateMany({ where, data: { value: 'f'.repeat(64) } }),
  ).rejects.toThrow();
});

it('a rotation of the encryption key forgets nothing, during it and after it', async () => {
  const { CREDENTIALS_ENCRYPTION_KEY: old } = w.t.env;
  const next = randomBytes(32).toString('base64');
  const [held, gone] = [await original(w, customer), await original(w, customer)];
  await hold(held.id);
  await hold(gone.id);
  await w.ok('DELETE', `/accounts/${gone.id}/credential`);
  const agreementId = await otherAgreement();
  const start = (current: string, previous?: string) =>
    startTestApp({
      env: {
        SYNTHETIC_SUPPLIER_URL: w.supplier.url,
        CREDENTIALS_ENCRYPTION_KEY: current,
        ...(previous ? { CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: previous } : {}),
      },
    });
  const refusedBy = async (t: TestApp) => {
    const operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    for (const { key } of [held, gone]) {
      const { id } = await bare(agreementId);
      const path = `/api/admin/supply/accounts/${id}/credential`;
      const res = await operator.request('PUT', path, credential(key));
      expect(res.statusCode, res.body).toBe(409);
    }
  };
  const both = await start(next, old);
  let only: TestApp | null = null;
  try {
    await refusedBy(both);
    only = await start(next);
    await both.app
      .get(KeyRotationService)
      .credentials(only.app.get<CredentialVaultPort>(CREDENTIAL_VAULT_PORT));
    await refusedBy(both);
    await refusedBy(only);
  } finally {
    // The other suites of this database use the old key.
    const back = await start(old, next);
    await back.app
      .get(KeyRotationService)
      .credentials(w.t.app.get<CredentialVaultPort>(CREDENTIAL_VAULT_PORT));
    for (const t of [both, only, back]) await t?.app.close();
  }
  await refusedBy(w.t);
}, 60_000);
