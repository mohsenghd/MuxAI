// Rotation of the two server keys. Never prints or logs a key, a secret or a verifier.
//   CREDENTIALS_ENCRYPTION_KEY  every stored blob is opened and sealed again under the current key
//   API_KEY_PEPPER              a verifier can be remade only from the secret, so keys move over when
//                               they are used; here the ones still on an old pepper are counted
import { Inject, Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import type { Env } from '@muxai/config';
import { AUDIT_PORT, CLOCK, CREDENTIAL_VAULT_PORT, type AuditPort, type Clock, type CredentialVaultPort } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { pepperId, peppers } from '../../../common/security/key-ring.ts';
import { ENV } from '../../../common/tokens.ts';
import { secondFactorBinding } from '../auth/second-factor.service.ts';

interface Target {
  table: string;
  id: string;
  column: string;
  binding: (id: string) => string;
}
/** Every column that holds a blob of the credential vault. A new one has to be added here. */
export const ENCRYPTED_COLUMNS: readonly Target[] = [
  { table: 'gateway_providers', id: 'id', column: 'encrypted_credentials', binding: (id) => id },
  { table: 'gateway_batch_items', id: 'id', column: 'request', binding: (id) => `batch:${id}:request` },
  { table: 'gateway_batch_items', id: 'id', column: 'response', binding: (id) => `batch:${id}:response` },
  { table: 'supply_credentials', id: 'id', column: 'encrypted_secret', binding: (id) => `supply-credential:${id}` },
  { table: 'supply_identity_keys', id: 'id', column: 'encrypted_key', binding: (id) => `supply-identity-key:${id}` },
  { table: 'second_factors', id: 'user_id', column: 'encrypted_secret', binding: secondFactorBinding },
];

export interface ColumnReport {
  column: string;
  current: number;
  /** Encrypted again by this run; with `check`, still waiting for it. */
  old: number;
  /** No configured key opens them. */
  unreadable: string[];
}
export interface PepperReport {
  current: number;
  /** Active keys that have not been used since the pepper changed. */
  previous: { id: string; workspaceId: string; lastUsedAt: string | null }[];
}
const PAGE = 200;
type Row = { id: string; blob: Uint8Array | null };

@Injectable()
export class KeyRotationService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CREDENTIAL_VAULT_PORT) private readonly vault: CredentialVaultPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** `current` knows only the current key. Repeatable; stopping half way loses nothing. */
  async credentials(current: CredentialVaultPort, { check = false } = {}): Promise<ColumnReport[]> {
    const reports: ColumnReport[] = [];
    for (const target of ENCRYPTED_COLUMNS) reports.push(await this.column(target, current, check));
    if (!check)
      await this.audit.record({
        principal: null,
        workspaceId: null,
        action: 'security.encryption_key_rotated',
        targetType: 'platform',
        targetId: null,
        metadata: { columns: reports.map((r) => ({ ...r, unreadable: r.unreadable.length })) },
      });
    return reports;
  }

  async apiKeys(): Promise<PepperReport> {
    const current = pepperId(peppers(this.env)[0]);
    const usable = {
      status: 'ACTIVE' as const,
      OR: [{ expiresAt: null }, { expiresAt: { gt: this.clock.now() } }],
    };
    const db = this.prisma.client;
    const previous = await db.apiKey.findMany({
      where: { AND: [usable, { OR: [{ pepperId: null }, { pepperId: { not: current } }] }] },
      select: { id: true, workspaceId: true, lastUsedAt: true },
      orderBy: [{ lastUsedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    });
    return {
      current: await db.apiKey.count({ where: { ...usable, pepperId: current } }),
      previous: previous.map((row) => ({ ...row, lastUsedAt: row.lastUsedAt?.toISOString() ?? null })),
    };
  }

  private async column(target: Target, current: CredentialVaultPort, check: boolean): Promise<ColumnReport> {
    const { table, id, column, binding } = target;
    const report: ColumnReport = { column: `${table}.${column}`, current: 0, old: 0, unreadable: [] };
    // Identifiers come from the constant list above, values are parameters.
    const page = `SELECT "${id}" AS id, "${column}" AS blob FROM "${table}"
      WHERE "${column}" IS NOT NULL AND "${id}" > $1 ORDER BY "${id}" LIMIT ${PAGE}`;
    for (let after = ''; ; ) {
      const rows = await this.prisma.client.$queryRawUnsafe<Row[]>(page, after);
      for (const row of rows) {
        after = row.id;
        const name = binding(row.id);
        if (!row.blob || opens(current, name, row.blob)) report.current += 1;
        else if (!opens(this.vault, name, row.blob)) report.unreadable.push(row.id);
        else {
          if (!check) await this.reseal(target, row.id, current);
          report.old += 1;
        }
      }
      if (rows.length < PAGE) return report;
    }
  }

  /** Under the row lock, so a credential replaced meanwhile is never overwritten with the old one. */
  private async reseal({ table, id, column, binding }: Target, rowId: string, current: CredentialVaultPort) {
    await this.prisma.client.$transaction(async (tx) => {
      const [row] = await tx.$queryRawUnsafe<Row[]>(
        `SELECT "${id}" AS id, "${column}" AS blob FROM "${table}" WHERE "${id}" = $1 FOR UPDATE`,
        rowId,
      );
      if (!row?.blob) return;
      const name = binding(rowId);
      const fields = this.vault.open(name, row.blob);
      const sealed = current.seal(name, fields);
      if (!isDeepStrictEqual(current.open(name, sealed), fields)) throw new Error('sealing failed its check');
      await tx.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = $1 WHERE "${id}" = $2`, sealed, rowId);
    });
  }
}

function opens(vault: CredentialVaultPort, name: string, blob: Uint8Array): boolean {
  try {
    vault.open(name, blob);
    return true;
  } catch {
    return false;
  }
}
