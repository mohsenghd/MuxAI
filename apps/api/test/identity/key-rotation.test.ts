// H4: both server keys are replaced on a database with real rows, through the real command.
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CREDENTIAL_VAULT_PORT, type CredentialVaultPort } from '@muxai/contracts';
import { ApiKeyVerifier } from '../../src/domains/identity/api-keys/api-key-verifier.ts';
import { DownloadLinks } from '../../src/common/downloads/download-links.service.ts';
import { MailQueue } from '../../src/domains/identity/mail/mail-queue.ts';
import { ENCRYPTED_COLUMNS } from '../../src/domains/identity/keys/key-rotation.service.ts';
import { parseRotation } from '../../src/domains/identity/keys/rotate-keys-cli.ts';
import { pepperId } from '../../src/common/security/key-ring.ts';
import { IdentityService } from '../../src/domains/supply/inventory/identity.service.ts';
import { InventoryWork } from '../../src/domains/supply/inventory/support.ts';
import { createUser, createWorkspaceWith, login, startTestApp, type TestApp } from './helpers.ts';

const apiRoot = path.resolve(import.meta.dirname, '..', '..');
const outDir = `dist-rotate-keys-${process.pid}`;

function command(args: string[], env: Record<string, string>) {
  const child = spawnSync(process.execPath, [path.join(outDir, 'rotate-keys.js'), ...args], {
    cwd: apiRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { code: child.status, output: child.stdout + child.stderr };
}

describe('key rotation', () => {
  let t: TestApp;
  const apps: TestApp[] = [];
  const start = async (env: Record<string, string>) => {
    const app = await startTestApp({ env });
    apps.push(app);
    return app;
  };
  beforeAll(async () => {
    const swcPackage = createRequire(import.meta.url).resolve('@swc/cli/package.json');
    const built = spawnSync(
      process.execPath,
      [path.join(path.dirname(swcPackage), 'bin', 'swc.js'), 'src', '-d', outDir, '--strip-leading-paths', '--quiet'],
      { cwd: apiRoot, encoding: 'utf8' },
    );
    if (built.status !== 0) throw new Error(`build failed: ${built.stderr}`);
    t = await start({});
  });
  afterAll(async () => {
    for (const { app } of apps) await app.close();
    rmSync(path.join(apiRoot, outDir), { recursive: true, force: true });
  });

  it('knows every encrypted column of the database', async () => {
    const columns = await t.db.$queryRaw<{ name: string }[]>`
      SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'bytea' ORDER BY 1`;
    expect(columns.map((c) => c.name)).toEqual(ENCRYPTED_COLUMNS.map((c) => `${c.table}.${c.column}`).sort());
  });

  it('encrypts every credential again; afterwards the old key is not needed', async () => {
    // Rows of other suites were sealed under the same key and take part.
    const vault = t.app.get<CredentialVaultPort>(CREDENTIAL_VAULT_PORT);
    const id = randomUUID();
    const secrets = { apiKey: `syn_${randomUUID()}` };
    await t.db.gatewayProvider.create({
      data: {
        id,
        kind: 'openai_compatible',
        name: `Rotation ${id}`,
        baseUrl: 'https://rotation.invalid/v1',
        encryptedCredentials: vault.seal(id, secrets),
      },
    });
    const supplier = await t.db.supplier.create({ data: { name: `Rotation ${id}`, billingCurrency: 'EUR' } });
    await t.db.supplyCredential.create({
      data: {
        id,
        supplierId: supplier.id,
        agreementId: 'a',
        providerId: id,
        kind: 'API_KEY',
        encryptedSecret: vault.seal(`supply-credential:${id}`, secrets),
        updatedByUserId: 'u',
      },
    });
    // A supplier key that an account had before the rotation and that is stored nowhere now.
    const seen = { apiKey: `syn_${randomUUID()}` };
    const agreement = await t.db.supplierAgreement.create({ data: { supplierId: supplier.id, name: id } });
    const [account, stranger] = await Promise.all(
      ['a', 'b'].map((name) =>
        t.db.supplyAccount.create({
          data: {
            displayName: name,
            supplierId: supplier.id,
            agreementId: agreement.id,
            providerId: id,
            supplyType: 'SUBSCRIPTION_CAPACITY',
            stateChangedAt: new Date(),
          },
        }),
      ),
    );
    const claim = (app: TestApp, accountId = '') =>
      app.app
        .get(InventoryWork)
        .run(null, (work) => app.app.get(IdentityService).claimCredential(work, accountId, seen, undefined));
    await claim(t, account?.id);
    const identityKey = await t.db.supplyIdentityKey.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
    const { userId } = await createUser(t);
    await t.db.secondFactor.create({
      data: { userId, createdAt: new Date(), encryptedSecret: vault.seal(`second-factor:${userId}`, secrets) },
    });
    const updatedAt = (await t.db.gatewayProvider.findUniqueOrThrow({ where: { id } })).updatedAt;

    const contents = async (keys: CredentialVaultPort) => {
      const all = new Map<string, unknown>();
      for (const { table, id: key, column, binding } of ENCRYPTED_COLUMNS)
        for (const row of await t.db.$queryRawUnsafe<{ id: string; blob: Uint8Array }[]>(
          `SELECT "${key}" AS id, "${column}" AS blob FROM "${table}" WHERE "${column}" IS NOT NULL`,
        ))
          all.set(`${table}.${column}.${row.id}`, keys.open(binding(row.id), row.blob));
      return all;
    };
    const before = await contents(vault);
    expect(before.size).toBeGreaterThanOrEqual(3);

    const oldKey = t.env.CREDENTIALS_ENCRYPTION_KEY;
    const newKey = randomBytes(32).toString('base64');
    const rotating = { CREDENTIALS_ENCRYPTION_KEY: newKey, CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: oldKey };
    const check = command(['credentials', '--check'], rotating);
    expect(check, check.output).toMatchObject({ code: 1, output: expect.stringContaining('Keep CREDENTIALS_ENCRYPTION') });
    // The check changed nothing.
    expect(await contents(vault)).toEqual(before);

    try {
      // Without the old key nothing is lost, only reported.
      const blind = command(['credentials'], { CREDENTIALS_ENCRYPTION_KEY: newKey, CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: '' });
      expect(blind, blind.output).toMatchObject({ code: 1, output: expect.stringContaining(`unreadable: ${id}`) });
      expect(await contents(vault)).toEqual(before);

      const done = command(['credentials'], rotating);
      expect(done, done.output).toMatchObject({ code: 0, output: expect.stringContaining('can be removed') });
      const after = await start({ CREDENTIALS_ENCRYPTION_KEY: newKey, CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: '' });
      expect(await contents(after.app.get<CredentialVaultPort>(CREDENTIAL_VAULT_PORT))).toEqual(before);
      const resealed = await t.db.supplyIdentityKey.findUniqueOrThrow({ where: { id: identityKey.id } });
      const known = { details: { reason: { code: 'CREDENTIAL_OF_OTHER_ACCOUNT', params: { accountId: account?.id } } } };
      await expect(claim(after, stranger?.id)).rejects.toMatchObject(known);
      const peppered = await start({
        CREDENTIALS_ENCRYPTION_KEY: newKey,
        CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: '',
        API_KEY_PEPPER: randomBytes(32).toString('hex'),
      });
      await expect(claim(peppered, stranger?.id)).rejects.toMatchObject(known);
      // Without the key it was sealed with, nothing is accepted, and the log says so from the start.
      await expect(claim(t, stranger?.id)).rejects.toMatchObject({ code: 'supply_identity_unavailable' });
      const lost = await start({ CREDENTIALS_ENCRYPTION_KEY: oldKey, CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: '' });
      expect(lost.logs()).toContain('supplier keys cannot be compared');
      await expect(lost.app.get(IdentityService).check()).rejects.toMatchObject({ code: 'supply_identity_unavailable' });
      expect(Buffer.from(resealed.encryptedKey).equals(Buffer.from(identityKey.encryptedKey))).toBe(false);
      await expect(contents(vault)).rejects.toThrow('not configured');
      expect((await t.db.gatewayProvider.findUniqueOrThrow({ where: { id } })).updatedAt).toEqual(updatedAt);

      const again = command(['credentials'], rotating);
      expect(again.output).toContain('gateway_providers.encrypted_credentials: ');
      expect(again.output).not.toMatch(/ [1-9]\d* encrypted again/);
      for (const text of [check, blind, done, again].map((r) => r.output))
        for (const hidden of [oldKey, newKey, secrets.apiKey]) expect(text).not.toContain(hidden);
    } finally {
      // The database is shared with the other suites, which use the original key.
      const back = command(['credentials'], { CREDENTIALS_ENCRYPTION_KEY: oldKey, CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: newKey });
      expect(back.code, back.output).toBe(0);
    }
    expect(await contents(vault)).toEqual(before);
  }, 120_000);

  it('keeps every API key working and moves it to the new pepper when it is used', async () => {
    const actor = await createUser(t);
    const workspaceId = await createWorkspaceWith(t, actor);
    const session = await login(t, actor);
    const issue = async (name: string) =>
      (await session.request('POST', '/api/workspaces/current/api-keys', { name })).json().data as {
        apiKey: { id: string };
        secret: string;
      };
    const [used, idle, legacy] = [await issue('used'), await issue('idle'), await issue('legacy')];
    // Issued before verifiers had versions.
    await t.db.apiKey.update({ where: { id: legacy.apiKey.id }, data: { pepperId: null } });

    const pepper = randomBytes(32).toString('hex');
    const env = { API_KEY_PEPPER: pepper, API_KEY_PEPPER_PREVIOUS: `${randomBytes(32).toString('hex')},${t.env.API_KEY_PEPPER}` };
    const during = (await start(env)).app.get(ApiKeyVerifier);
    for (const key of [used, legacy]) expect(await during.verify(key.secret)).toMatchObject({ workspaceId });
    expect(await during.verify(`${used.secret.slice(0, -4)}AAAA`)).toBeNull();
    await during.flush();
    const rows = await t.db.apiKey.findMany({ where: { workspaceId }, select: { id: true, pepperId: true } });
    const versions = new Map(rows.map((row) => [row.id, row.pepperId]));
    expect([used, idle, legacy].map((key) => versions.get(key.apiKey.id))).toEqual([
      pepperId(pepper),
      pepperId(t.env.API_KEY_PEPPER),
      pepperId(pepper),
    ]);
    const report = command(['api-keys'], env);
    expect(report).toMatchObject({ code: 1, output: expect.stringContaining('Keep API_KEY_PEPPER_PREVIOUS') });
    expect(report.output).not.toContain(pepper);

    // With the old pepper gone, exactly the keys that were not used in between stop working.
    const after = (await start({ API_KEY_PEPPER: pepper })).app.get(ApiKeyVerifier);
    expect(await after.verify(used.secret)).not.toBeNull();
    expect(await after.verify(legacy.secret)).not.toBeNull();
    expect(await after.verify(idle.secret)).toBeNull();
    expect(await during.verify(idle.secret)).not.toBeNull();
    await during.flush();
    expect(await after.verify(idle.secret)).not.toBeNull();
  }, 60_000);

  it('keeps download links and queued mail working during the rotation', async () => {
    const during = await start({ API_KEY_PEPPER: randomBytes(32).toString('hex'), API_KEY_PEPPER_PREVIOUS: t.env.API_KEY_PEPPER });
    const { nonce, token } = t.app.get(MailQueue).newToken();
    expect(during.app.get(MailQueue).tokensOf(nonce)).toContain(token);
    expect(during.app.get(MailQueue).newToken().token).not.toBe(token);

    const principal = {
      kind: 'session', userId: 'u', sessionId: 's', workspaceId: 'w', role: 'ADMIN',
      isPlatformOperator: false, workspaceIsReseller: false,
    } as const;
    const { url } = t.app.get(DownloadLinks).create(principal, {
      ref: { workspaceId: 'w', area: 'exports', objectId: randomUUID() },
      fileName: 'x.csv',
      contentType: 'text/csv',
      ttlSeconds: 1,
    });
    during.clock.advance(5000);
    const signed = new URL(url).searchParams.get('token') ?? '';
    // Expired, which is checked only after the signature.
    await expect(during.app.get(DownloadLinks).open(principal, signed)).rejects.toMatchObject({ code: 'LINK_EXPIRED' });
    await expect(during.app.get(DownloadLinks).open(principal, `${signed}x`)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses anything it does not understand', () => {
    expect(parseRotation(['credentials'])).toEqual({ kind: 'credentials', check: false });
    for (const bad of [[], ['credentials', '--force'], ['api-keys', 'x'], ['credentials', '--check', 'x'], ['help']])
      expect(parseRotation(bad)).toBeNull();
  });
});
