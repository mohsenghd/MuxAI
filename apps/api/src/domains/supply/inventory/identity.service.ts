// A supplier-side account is one MuxAI account: a hold, a limit and a used allowance belong to the
// key and to the supplier's own reference, so neither may appear under a second account. Every key
// an account has ever had stays known as a keyed fingerprint, also after it was removed, replaced
// or archived. The secret itself is never kept here, logged or reported.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import {
  AppError,
  CREDENTIAL_VAULT_PORT,
  type CredentialVaultPort,
  type InventoryRefusalCode,
  type SupplyIdentityErrorCode,
} from '@muxai/contracts';
import type { SupplyAccount } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { LimitsInForceService } from './limits-in-force.service.ts';
import { InventoryWork, refused, type Tx, type Work } from './support.ts';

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
type Owner = Pick<SupplyAccount, 'id' | 'supplierId' | 'agreementId'>;

@Injectable()
export class IdentityService implements OnApplicationBootstrap {
  private readonly logger = new Logger('SupplyIdentity');

  constructor(
    private readonly work: InventoryWork,
    private readonly limits: LimitsInForceService,
    @Inject(CREDENTIAL_VAULT_PORT) private readonly vault: CredentialVaultPort,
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
   * against that account. The caller holds the row lock of the account.
   */
  async claimCredential(
    { tx, note }: Work,
    accountId: string,
    fields: Fields,
    takeOver: { reason: string } | undefined,
  ): Promise<void> {
    const key = await this.recordStored(tx);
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
    await this.record(tx, key, [{ accountId, value }]);
  }

  /**
   * One live account per supplier and reference, whatever the agreement. `account.id` is null for a
   * new one. References are compared exactly, after the trim of the request schema: whether a
   * supplier ignores case is not known here. `regrouping`: the same edit goes on to change the
   * group of the account.
   */
  async claimReference(
    tx: Tx,
    account: Omit<Owner, 'id'> & { id: string | null },
    reference: string,
    { regrouping = false } = {},
  ): Promise<void> {
    await lock(tx);
    const { supplierId, agreementId } = account;
    const others = account.id === null ? {} : { id: { not: account.id } };
    const live = await tx.supplyAccount.findFirst({
      // Inside one agreement the unique index answers, archived accounts included.
      where: {
        supplierId,
        supplierAccountReference: reference,
        archivedAt: null,
        agreementId: { not: agreementId },
        ...others,
      },
      select: { id: true },
    });
    if (live)
      throw AppError.conflict(
        'REFERENCE_TAKEN' satisfies SupplyIdentityErrorCode,
        'The supplier already has an account with this reference.',
        { field: 'supplierAccountReference', accountId: live.id },
      );
    const former = await tx.supplyAccount.findMany({
      where: {
        supplierId,
        ...others,
        OR: [
          { supplierAccountReference: reference, archivedAt: { not: null } },
          { identities: { some: { kind: 'REFERENCE', value: reference } } },
        ],
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    await this.limits.assertNothingStands(
      tx,
      account.id === null ? 'create' : 'edit',
      account.id,
      former.map(({ id }) => id),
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

  /** Two live accounts of an older installation may have one key; neither gets routing (again). */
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
      select: { id: true, supplierId: true, supplierAccountReference: true, credentialId: true },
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
      groups.set(name, { code, ids: [...group.ids, id] });
    };
    for (const { id, supplierId, supplierAccountReference, credentialId } of accounts) {
      const secret = credentialId === null ? undefined : secrets.get(credentialId);
      if (credentialId !== null && secret === undefined) unreadable.push(id);
      if (secret !== undefined) add('CREDENTIAL_OF_OTHER_ACCOUNT', [secret], id);
      if (supplierAccountReference !== null)
        add('REFERENCE_OF_OTHER_ACCOUNT', [supplierId, supplierAccountReference.trim()], id);
    }
    return { groups: [...groups.values()].filter(({ ids }) => ids.length > 1), unreadable };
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

/** Every comparison and what follows from it: one at a time in the whole installation. */
async function lock(tx: Tx): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('muxai:supply-identity', 0))`;
}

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
