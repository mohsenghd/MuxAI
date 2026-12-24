// A supplier-side account is one MuxAI account: a hold, a limit and a used allowance belong to the
// key and to the supplier's own reference, so neither may appear under a second account. Every key
// an account has ever had stays known as a keyed fingerprint, also after it was removed, replaced
// or archived. The secret itself is never kept here, logged or reported.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AppError,
  CREDENTIAL_VAULT_PORT,
  PROVIDER_CREDENTIAL_PORT,
  type CredentialVaultPort,
  type InventoryRefusalCode,
  type ProviderCredentialPort,
  type SupplyIdentityErrorCode,
} from '@muxai/contracts';
import type { SupplyAccount } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { ConnectionLookup, sellerOf } from './connection-facts.ts';
import { LimitsInForceService } from './limits-in-force.service.ts';
import { normalizeReference, referenceScopes } from './reference.ts';
import { InventoryWork, refused, requirePort, type Tx, type Work } from './support.ts';

export const credentialBinding = (id: string) => `supply-credential:${id}`;
/** A binding of its own: the key does not open as a credential, and no credential as the key. */
export const identityKeyBinding = (id: string) => `supply-identity-key:${id}`;

interface IdentityKey {
  id: string;
  key: Buffer;
}
/** Shape of a reconciliation difference: IDs only. */
export interface IdentityDifference {
  subject: string;
  expected: string;
  actual: string;
}
type Fields = Record<string, string>;
type Holder = Pick<SupplyAccount, 'supplierId' | 'agreementId' | 'providerId'>;

@Injectable()
export class IdentityService implements OnApplicationBootstrap {
  private readonly logger = new Logger('SupplyIdentity');

  constructor(
    private readonly work: InventoryWork,
    private readonly limits: LimitsInForceService,
    private readonly connections: ConnectionLookup,
    @Inject(CREDENTIAL_VAULT_PORT) private readonly vault: CredentialVaultPort,
    private readonly modules: ModuleRef,
  ) {}

  /** A restored database without its encryption key must not look like "no duplicates". */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const row = await latestKey(this.work.db);
      if (row) this.openKey(row);
    } catch (error) {
      this.logger.error(`supplier keys cannot be compared: ${describeError(error)}`);
    }
  }

  /**
   * Refuses a key that belongs, or ever belonged, to another account; otherwise records it for this
   * one. The key of an archived account may be taken over with a reason while nothing stands
   * against that account. Never a key of an ordinary provider: what was bought under an agreement
   * and what is metered stay apart. The caller holds the row lock of the account.
   */
  async claimCredential(
    { tx, note }: Work,
    accountId: string,
    fields: Fields,
    takeOver: { reason: string } | undefined,
  ): Promise<void> {
    const key = await this.recordStored(tx);
    await lockSecrets(tx, key, fields);
    const value = fingerprint(key, fields);
    const holders = await tx.supplyAccountIdentity.findMany({
      where: { kind: 'CREDENTIAL', value },
      select: { accountId: true, account: { select: { archivedAt: true } } },
      orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
    });
    const others = holders.filter((holder) => holder.accountId !== accountId);
    const live = others.find((holder) => holder.account.archivedAt === null);
    if (live) refuse('CREDENTIAL_OF_OTHER_ACCOUNT', live.accountId);
    const archived = others.map((holder) => holder.accountId);
    if (archived[0] !== undefined) {
      const known = holders.length > others.length;
      if (!known && !takeOver) refuse('CREDENTIAL_OF_ARCHIVED_ACCOUNT', archived[0]);
      await this.limits.assertNothingStands(tx, 'set_credential', accountId, archived);
      if (!known)
        await note('supply.credential.taken_over', 'supply_account', accountId, {
          from: archived,
          reason: takeOver?.reason,
        });
    }
    // After the lock: a provider that was storing this key has committed by now, or waits for us.
    const providers = requirePort(this.providerCredentials(), 'ProviderCredentialPort');
    if (await providers.credentialInProviders(proofOf(fields), { transaction: tx }))
      throw refused('set_credential', {
        code: 'CREDENTIAL_OF_PROVIDER' satisfies InventoryRefusalCode,
      });
    await this.record(tx, key, [{ accountId, value }]);
  }

  /** Looked up on use: the gateway in turn depends on the inventory. */
  private providerCredentials(): ProviderCredentialPort | undefined {
    try {
      return this.modules.get<ProviderCredentialPort>(PROVIDER_CREDENTIAL_PORT, { strict: false });
    } catch {
      return undefined;
    }
  }

  /**
   * One live account per reference at the supplier and at the seller behind the connection, whatever
   * the agreement and however the reference is written. A former reference of a live account stays
   * its own: the seller knows the account by it. Of an archived account it is free again under
   * another agreement when nothing stands against that account any more; the use of a bundle always
   * does. `account.id` is null for a new one, `providerId` the connection it is going to have.
   * `regrouping`: the same edit goes on to change the group of the account.
   */
  async claimReference(
    tx: Tx,
    account: Holder & { id: string | null },
    reference: string,
    { regrouping = false } = {},
  ): Promise<void> {
    await lock(tx);
    const wanted = normalizeReference(reference);
    const holders = (await referencesOf(tx)).filter(
      (holder) => holder.id !== account.id && normalizeReference(holder.reference) === wanted,
    );
    if (holders.length === 0) return;
    const connections = await this.connections.of(
      tx,
      [account, ...holders].map(({ providerId }) => providerId),
    );
    const scopes = ({ supplierId, providerId }: Holder) =>
      referenceScopes(supplierId, sellerOf(connections.get(providerId)));
    const own = scopes(account);
    const same = holders.filter((holder) => scopes(holder).some((scope) => own.includes(scope)));
    const taken =
      same.find(({ archivedAt, former }) => archivedAt === null && !former) ??
      same.find(({ archivedAt }) => archivedAt === null) ??
      same.find(({ agreementId, former }) => agreementId === account.agreementId && !former);
    if (taken)
      throw AppError.conflict(
        'REFERENCE_TAKEN' satisfies SupplyIdentityErrorCode,
        'The seller account with this reference is, or was, another account here.',
        { field: 'supplierAccountReference', accountId: taken.id },
      );
    await this.limits.assertNothingStands(
      tx,
      account.id === null ? 'create' : 'edit',
      account.id,
      [...new Set(same.map(({ id }) => id))],
      { regrouping },
    );
  }

  /** An account that gives up its reference stays known under it. */
  async rememberReference(tx: Tx, accountId: string, reference: string): Promise<void> {
    await tx.supplyAccountIdentity.createMany({
      data: [{ accountId, kind: 'REFERENCE', value: reference, recordedAt: this.work.now() }],
      skipDuplicates: true,
    });
  }

  /**
   * Whether one of these values is, or ever was, the credential of a supply account. Every value is
   * compared on its own, whatever its field is called: another area names its fields differently.
   * Takes the lock of the comparisons, so a key that is being stored right now is seen, too, and a
   * lock on every value: until `tx` ends the inventory does not store it either.
   */
  async isKnown(tx: Tx, credentials: Readonly<Fields>): Promise<boolean> {
    const key = await this.recordStored(tx);
    const values = await lockSecrets(tx, key, credentials);
    if (values.length === 0) return false;
    const found = await tx.supplyAccountIdentity.count({
      where: { kind: 'CREDENTIAL', value: { in: values } },
    });
    return found > 0;
  }

  /** Before a stored key is destroyed. */
  async rememberCredential(tx: Tx, accountId: string): Promise<void> {
    await lock(tx);
    const key = await latestKey(tx);
    const known =
      key &&
      (await tx.supplyAccountIdentity.count({
        where: { accountId, kind: 'CREDENTIAL', keyId: key.id },
      }));
    if (!known) await this.recordStored(tx);
  }

  /**
   * Two live accounts of an older installation may have one key or one reference; neither gets
   * routing (again). A common quota group is no exception: the second account would add a term, a
   * concurrency and a hold of its own to what the seller has as one account.
   */
  async assertSole(tx: Tx, accountId: string): Promise<void> {
    await lock(tx);
    const group = (await this.duplicates(tx)).groups.find(({ ids }) => ids.includes(accountId));
    const other = group?.ids.find((id) => id !== accountId);
    if (group && other) refuse(group.code, other, 'enable_routing');
  }

  /** Records what is not recorded yet and returns how many accounts still are not. */
  async backfill(): Promise<{ unreadable: number }> {
    return this.work.run(null, async ({ tx }) => {
      const { id } = await this.recordStored(tx);
      return { unreadable: await tx.supplyAccount.count({ where: unrecorded(id) }) };
    });
  }

  /** For the reconciliation. Changes nothing; throws when the keys cannot be compared. */
  async check(): Promise<IdentityDifference[]> {
    const { db } = this.work;
    const row = await latestKey(db);
    if (row) this.openKey(row);
    const { groups, unreadable } = await db.$transaction((tx) => this.duplicates(tx));
    const duplicates = groups.map(({ code, ids }) => ({
      subject: `accounts ${ids.join(', ')}`,
      expected:
        code === 'CREDENTIAL_OF_OTHER_ACCOUNT'
          ? 'one account per supplier key'
          : 'one account per supplier reference',
      actual: `${ids.length} accounts`,
    }));
    // An account whose key cannot be compared is not covered by the lines above.
    return [
      ...duplicates,
      ...unreadable.map((id) => ({
        subject: `account ${id}`,
        expected: 'a readable credential',
        actual: 'unreadable',
      })),
    ];
  }

  private async duplicates(
    tx: Tx,
  ): Promise<{ groups: { code: DuplicateCode; ids: string[] }[]; unreadable: string[] }> {
    const accounts = await tx.supplyAccount.findMany({
      where: { archivedAt: null },
      select: { id: true, credentialId: true },
      orderBy: { id: 'asc' },
    });
    const secrets = new Map<string, string>();
    for (const row of await tx.supplyCredential.findMany())
      try {
        secrets.set(
          row.id,
          secretOf(this.vault.open(credentialBinding(row.id), row.encryptedSecret)),
        );
      } catch {
        // Unreadable: it serves no request. Its accounts are returned below.
      }
    const unreadable: string[] = [];
    const groups = new Map<string, { code: DuplicateCode; ids: string[] }>();
    const add = (code: DuplicateCode, by: string[], id: string) => {
      const name = JSON.stringify([code, ...by]);
      const group = groups.get(name) ?? { code, ids: [] };
      if (!group.ids.includes(id)) groups.set(name, { code, ids: [...group.ids, id] });
    };
    for (const { id, credentialId } of accounts) {
      const secret = credentialId === null ? undefined : secrets.get(credentialId);
      if (credentialId !== null && secret === undefined) unreadable.push(id);
      if (secret !== undefined) add('CREDENTIAL_OF_OTHER_ACCOUNT', [secret], id);
    }
    const live = (await referencesOf(tx)).filter(({ archivedAt }) => archivedAt === null);
    const connections = await this.connections.of(
      tx,
      live.map(({ providerId }) => providerId),
    );
    for (const { id, supplierId, providerId, reference } of live) {
      const value = normalizeReference(reference);
      if (value === '') continue;
      for (const scope of referenceScopes(supplierId, sellerOf(connections.get(providerId))))
        add('REFERENCE_OF_OTHER_ACCOUNT', [scope, value], id);
    }
    // The same accounts can have one supplier and one seller, or several references, in common.
    const found = new Map(
      [...groups.values()]
        .filter(({ ids }) => ids.length > 1)
        .map((group) => [JSON.stringify([group.code, ...group.ids]), group]),
    );
    return { groups: [...found.values()], unreadable };
  }

  /**
   * Takes the lock and fingerprints every stored key that has none yet, so a comparison never
   * depends on whether the hourly job has run. An unreadable one is tried again next time.
   */
  private async recordStored(tx: Tx): Promise<IdentityKey> {
    await lock(tx);
    const key = await this.key(tx);
    const missing = await tx.supplyAccount.findMany({
      where: unrecorded(key.id),
      select: { id: true, credential: { select: { id: true, encryptedSecret: true } } },
    });
    const rows: { accountId: string; value: string }[] = [];
    for (const { id, credential } of missing)
      try {
        if (!credential) continue;
        const fields = this.vault.open(
          credentialBinding(credential.id),
          credential.encryptedSecret,
        );
        rows.push({ accountId: id, value: fingerprint(key, fields) });
      } catch {
        // It serves no request either; counted by `backfill`.
      }
    await this.record(tx, key, rows);
    return key;
  }

  private async record(tx: Tx, key: IdentityKey, rows: { accountId: string; value: string }[]) {
    if (rows.length === 0) return;
    const recordedAt = this.work.now();
    await tx.supplyAccountIdentity.createMany({
      data: rows.map((row) => ({ ...row, kind: 'CREDENTIAL', keyId: key.id, recordedAt })),
      skipDuplicates: true,
    });
  }

  /** Under the lock: processes that start together end up with one key. */
  private async key(tx: Tx): Promise<IdentityKey> {
    const row = await latestKey(tx);
    if (row) return this.openKey(row);
    const id = randomUUID();
    const key = randomBytes(32);
    const sealed = this.vault.seal(identityKeyBinding(id), { key: key.toString('base64') });
    await tx.supplyIdentityKey.create({ data: { id, encryptedKey: sealed } });
    return { id, key };
  }

  private openKey(row: { id: string; encryptedKey: Uint8Array }): IdentityKey {
    let key: Buffer;
    try {
      const fields = this.vault.open(identityKeyBinding(row.id), row.encryptedKey);
      key = Buffer.from(fields.key ?? '', 'base64');
    } catch (error) {
      this.logger.error(`the identity key cannot be opened: ${describeError(error)}`);
      throw unavailable();
    }
    if (key.length !== 32) throw unavailable();
    return { id: row.id, key };
  }
}

type DuplicateCode = Extract<
  InventoryRefusalCode,
  'CREDENTIAL_OF_OTHER_ACCOUNT' | 'REFERENCE_OF_OTHER_ACCOUNT'
>;

function refuse(code: InventoryRefusalCode, accountId: string, action = 'set_credential'): never {
  throw refused(action, { code, params: { accountId } });
}

const unavailable = () =>
  new AppError(
    503,
    'supply_identity_unavailable' satisfies SupplyIdentityErrorCode,
    'Supplier keys cannot be compared: the encryption key of this database is not configured.',
  );

const unrecorded = (keyId: string) =>
  ({
    credentialId: { not: null },
    identities: { none: { kind: 'CREDENTIAL', keyId } },
  }) as const;

const latestKey = (db: Pick<Tx, 'supplyIdentityKey'>) =>
  db.supplyIdentityKey.findFirst({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });

/** Every reference an account has or had, by account. */
async function referencesOf(tx: Tx) {
  const select = {
    id: true,
    supplierId: true,
    agreementId: true,
    providerId: true,
    archivedAt: true,
  } as const;
  const current = await tx.supplyAccount.findMany({
    where: { supplierAccountReference: { not: null } },
    select: { ...select, supplierAccountReference: true },
  });
  const former = await tx.supplyAccountIdentity.findMany({
    where: { kind: 'REFERENCE' },
    select: { value: true, account: { select } },
  });
  return [
    ...current.map(({ supplierAccountReference, ...account }) => ({
      ...account,
      reference: supplierAccountReference ?? '',
      former: false,
    })),
    ...former.map(({ value, account }) => ({ ...account, reference: value, former: true })),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Every comparison and what follows from it: one at a time in the whole installation, whatever the
 * suppliers and sellers. So a claim has no lock per scope that two claims could take in different
 * order, and it locks no supplier row. Before it come the rows of the account and the providers,
 * after it the secrets (sorted, see `lockSecrets`) and the counters (all in one call).
 */
async function lock(tx: Tx): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('muxai:supply-identity', 0))`;
}

/**
 * Of two transactions that are about to store one secret, here or under Providers, the second waits.
 * Always after `lock`, and in one order. Returns the fingerprint of every value on its own.
 */
async function lockSecrets(
  tx: Tx,
  key: IdentityKey,
  credentials: Readonly<Fields>,
): Promise<string[]> {
  const values = Object.values(credentials)
    .filter((value) => value.trim() !== '')
    .flatMap((value) => [
      fingerprint(key, { apiKey: value }),
      fingerprint(key, { serviceAccountKey: value }),
    ]);
  const sorted = [...new Set(values)].sort();
  for (const value of sorted)
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`muxai:supply-secret:${value}`}, 0))`;
  return sorted;
}

/** Without the name of the client, which several secrets may have in common. */
const proofOf = (fields: Fields): Fields =>
  Object.fromEntries(Object.entries(fields).filter(([field]) => field !== 'clientId'));

/** The part that proves the identity to the supplier, whatever kind it was entered as. */
function secretOf(fields: Fields): string {
  const secret = fields.apiKey ?? fields.clientSecret ?? fields.accessToken;
  if (secret !== undefined) return secret.trim();
  const document = fields.serviceAccountKey ?? JSON.stringify(Object.entries(fields).sort());
  // The same key file with other line breaks or another order of its fields is the same key.
  return privateKeyOf(document) ?? document.replaceAll(/\s/g, '');
}

function privateKeyOf(document: string): string | null {
  try {
    const { private_key: key } = JSON.parse(document) as { private_key?: unknown };
    return typeof key === 'string' && key.trim() !== '' ? key.replaceAll(/\s/g, '') : null;
  } catch {
    return null;
  }
}

const fingerprint = ({ key }: IdentityKey, fields: Fields): string =>
  createHmac('sha256', key).update(secretOf(fields)).digest('hex');
