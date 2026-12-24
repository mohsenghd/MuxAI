// Programmatic supplier credentials. Write-only: nothing here returns a secret except `open`,
// which the directory port hands to the gateway for the upstream call.
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CREDENTIAL_VAULT_PORT,
  type CredentialVaultPort,
  type LinkSupplyCredential,
  type Principal,
  type SetSupplyCredential,
  type SupplyCredentialDto,
} from '@muxai/contracts';
import type { SupplyAccount, SupplyCredential } from '@muxai/database';
import { refusedInteractiveKey } from '@muxai/gateway';
import {
  callRefusal,
  ConnectionLookup,
  credentialRefusal,
  type ConnectionFacts,
} from './connection-facts.ts';
import { credentialBinding as binding, IdentityService } from './identity.service.ts';
import { looksLikeBrowserSession, looksLikeSecret } from './secrets.ts';
import { LifecycleService, lockAccount } from './lifecycle.service.ts';
import { assertOrigin, lockProviders } from './provider-origin.ts';
import {
  InventoryWork,
  operatorId,
  refused,
  unknownReference,
  type Tx,
  type Work,
} from './support.ts';

/** What was found out with one key says nothing about another. */
const UNVERIFIED = {
  lastVerifiedAt: null,
  lastVerificationOk: null,
  lastCheckStatus: null,
  lastCheckDetail: null,
  lastCheckFailureClass: null,
  lastSyncErrorCode: null,
  lastSyncErrorAt: null,
  attestedAt: null,
  attestedByUserId: null,
  attestationEvidence: null,
  attestationReference: null,
} as const;

@Injectable()
export class CredentialsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly lifecycle: LifecycleService,
    private readonly identity: IdentityService,
    private readonly connections: ConnectionLookup,
    @Inject(CREDENTIAL_VAULT_PORT) private readonly vault: CredentialVaultPort,
  ) {}

  async read(accountId: string): Promise<SupplyCredentialDto | null> {
    const account = await this.work.db.supplyAccount.findUnique({
      where: { id: accountId },
      select: { credential: { select: { kind: true, last4: true, updatedAt: true } } },
    });
    if (!account) throw AppError.notFound();
    return account.credential && toDto(account.credential);
  }

  /**
   * Decrypted fields for the upstream call. Never log, return or export the result. Whatever is
   * sent to a supplier needs this, so an address that is not approved any more gets no key.
   */
  async open(accountId: string): Promise<Record<string, string>> {
    const account = await this.work.db.supplyAccount.findUnique({
      where: { id: accountId },
      select: { providerId: true, credential: { select: { id: true, encryptedSecret: true } } },
    });
    if (!account) throw AppError.notFound();
    const refusal = callRefusal(await this.connections.one(this.work.db, account.providerId));
    if (refusal) throw refused('open_credential', refusal);
    if (!account.credential) throw refused('open_credential', { code: 'CREDENTIAL_MISSING' });
    return this.vault.open(binding(account.credential.id), account.credential.encryptedSecret);
  }

  async set(
    principal: Principal,
    accountId: string,
    { credential, expectedOrigin, takeOver }: SetSupplyCredential,
  ): Promise<SupplyCredentialDto> {
    const { kind } = credential;
    const fields: Record<string, string> = { ...credential.fields };
    assertProgrammatic(fields);
    assertReason(takeOver);
    const userId = operatorId(principal);
    return this.work.run(principal, async (work) => {
      const account = await this.lockOpen(work.tx, accountId, 'set_credential');
      const origins = await lockProviders(work.tx, [account.providerId]);
      assertOrigin(expectedOrigin, origins.get(account.providerId) ?? null);
      assertStorable(await this.connections.one(work.tx, account.providerId), kind, fields);
      await this.identity.claimCredential(work, accountId, fields, takeOver);
      // A row that another account still points to (archived, or of an older installation) is its.
      const shared =
        account.credentialId !== null &&
        (await work.tx.supplyAccount.count({
          where: { credentialId: account.credentialId, id: { not: accountId } },
        })) > 0;
      const id = shared ? randomUUID() : (account.credentialId ?? randomUUID());
      const data = {
        kind,
        encryptedSecret: this.vault.seal(binding(id), fields),
        last4: lastFour(fields),
        updatedByUserId: userId,
      };
      const row = await work.tx.supplyCredential.upsert({
        where: { id },
        create: {
          id,
          supplierId: account.supplierId,
          agreementId: account.agreementId,
          providerId: account.providerId,
          ...data,
        },
        update: data,
      });
      await work.note('supply.credential.set', 'supply_account', accountId, {
        reference: id,
        kind,
        replaced: account.credentialId !== null,
      });
      await this.attach(work, accountId, id, userId);
      return toDto(row);
    });
  }

  /**
   * The stored key of an archived account of the same agreement and connection, without typing it
   * again. A live account keeps its key to itself: 409 CREDENTIAL_OF_OTHER_ACCOUNT.
   */
  async link(
    principal: Principal,
    accountId: string,
    { credentialId, expectedOrigin, takeOver }: LinkSupplyCredential,
  ): Promise<SupplyCredentialDto> {
    assertReason(takeOver);
    const userId = operatorId(principal);
    return this.work.run(principal, async (work) => {
      const account = await this.lockOpen(work.tx, accountId, 'set_credential');
      const row = await work.tx.supplyCredential.findUnique({ where: { id: credentialId } });
      if (!row) throw unknownReference('credentialId');
      if (row.agreementId !== account.agreementId || row.providerId !== account.providerId)
        throw AppError.conflict(
          'CREDENTIAL_NOT_SHAREABLE',
          'A credential stays within one agreement and one connection.',
        );
      const origins = await lockProviders(work.tx, [account.providerId]);
      assertOrigin(expectedOrigin, origins.get(account.providerId) ?? null);
      if (account.credentialId !== credentialId) {
        const secret = this.vault.open(binding(credentialId), row.encryptedSecret);
        assertStorable(await this.connections.one(work.tx, account.providerId), row.kind, secret);
        await this.identity.claimCredential(work, accountId, secret, takeOver);
        await this.detach(work.tx, account);
      }
      await work.note('supply.credential.linked', 'supply_account', accountId, {
        reference: credentialId,
      });
      await this.attach(work, accountId, credentialId, userId);
      return toDto(row);
    });
  }

  async remove(principal: Principal, accountId: string): Promise<void> {
    await this.work.run(principal, async (work) => {
      const account = await this.lockOpen(work.tx, accountId, 'remove_credential');
      if (!account.credentialId) return;
      await this.detach(work.tx, account);
      await work.note('supply.credential.removed', 'supply_account', accountId, {
        reference: account.credentialId,
      });
    });
  }

  /** Unlinks and disables routing; a secret nobody uses any more is destroyed. */
  async detach(tx: Tx, account: Pick<SupplyAccount, 'id' | 'credentialId'>): Promise<void> {
    if (!account.credentialId) return;
    await this.identity.rememberCredential(tx, account.id);
    await tx.supplyAccount.update({
      where: { id: account.id },
      data: { credentialId: null, routingEnabled: false, ...UNVERIFIED },
    });
    await tx.supplyCredential.deleteMany({
      where: { id: account.credentialId, accounts: { none: {} } },
    });
  }

  /** Changes whenever the stored secret changes. */
  async stamp(
    db: Pick<Tx, 'supplyCredential'>,
    credentialId: string | null,
  ): Promise<string | null> {
    if (!credentialId) return null;
    const row = await db.supplyCredential.findUnique({
      where: { id: credentialId },
      select: { encryptedSecret: true },
    });
    return row && Buffer.from(row.encryptedSecret).toString('base64');
  }

  private async lockOpen(tx: Tx, id: string, action: string): Promise<SupplyAccount> {
    if ((await lockAccount(tx, id)) === 'ARCHIVED')
      throw refused(action, { code: 'ACCOUNT_ARCHIVED' });
    return tx.supplyAccount.findUniqueOrThrow({ where: { id } });
  }

  /** With a new credential the account has to be verified again before it is activated. */
  private async attach(
    work: Work,
    accountId: string,
    credentialId: string,
    userId: string,
  ): Promise<void> {
    await work.tx.supplyAccount.update({
      where: { id: accountId },
      data: { credentialId, ...UNVERIFIED },
    });
    await this.lifecycle.apply(
      work,
      accountId,
      'PENDING_VERIFICATION',
      { kind: 'operator', actorUserId: userId, reason: 'credential_set' },
      ['PENDING_SETUP', 'READY'],
    );
  }
}

function toDto(row: Pick<SupplyCredential, 'kind' | 'last4' | 'updatedAt'>): SupplyCredentialDto {
  return { kind: row.kind, last4: row.last4, updatedAt: row.updatedAt.toISOString() };
}

/** What the connection takes. Nothing at all while the seller has issued a portal login only. */
function assertStorable(
  connection: ConnectionFacts | null,
  kind: string,
  fields: Record<string, string>,
): void {
  const refusal = credentialRefusal(connection);
  if (refusal) throw refused('set_credential', refusal);
  const profile = connection?.profile;
  if (!profile) return;
  if (!profile.credentialKinds.includes(kind))
    throw AppError.badRequest(
      'CREDENTIAL_KIND_NOT_OFFERED',
      'This product does not take this kind of credential.',
      { field: 'credential.kind', expected: [...profile.credentialKinds] },
    );
  if (Object.values(fields).some((value) => refusedInteractiveKey(profile, value) !== null))
    throw AppError.badRequest(
      'CREDENTIAL_INTERACTIVE_ONLY',
      'This key belongs to a plan that its seller limits to interactive use.',
      { field: 'credential.fields' },
    );
}

/** Of the secret field, and only when four characters are a small part of it. */
function lastFour(fields: Record<string, string>): string | null {
  const value = fields.apiKey ?? fields.clientSecret ?? fields.accessToken;
  return value !== undefined && value.length >= 12 ? value.slice(-4) : null;
}

function assertReason(takeOver: { reason: string } | undefined): void {
  if (takeOver && looksLikeSecret(takeOver.reason))
    throw AppError.badRequest('SECRET_NOT_ALLOWED', 'This text looks like a secret.', {
      field: 'takeOver.reason',
    });
}

/** The kinds already exclude it; this catches a browser session pasted into a key field. */
function assertProgrammatic(fields: Record<string, string>): void {
  for (const [field, value] of Object.entries(fields))
    if (looksLikeBrowserSession(value))
      throw AppError.badRequest(
        'CREDENTIAL_NOT_PROGRAMMATIC',
        'This looks like a browser session. Only credentials the supplier documents for programs are stored.',
        { field },
      );
}
