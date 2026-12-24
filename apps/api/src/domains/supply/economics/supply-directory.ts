// What economics asks the inventory: names, and whether a reference exists.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppError,
  SUPPLY_DIRECTORY_PORT,
  type AgreementView,
  type SupplyAccountSummary,
  type SupplyDirectoryPort,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { Tx } from './database.ts';

export const unknownReference = (field: string) =>
  AppError.badRequest('UNKNOWN_REFERENCE', `Unknown ${field}`, { field });

/** The question of `bundles` for one account, asked through the caller's transaction. */
export async function isBundle(tx: Tx, accountId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ bundle: boolean }[]>`
    SELECT c.commercial_mode = 'BUNDLE'
           OR (c.commercial_mode = 'HYBRID' AND EXISTS (
                 SELECT 1 FROM supply_quota_definitions d
                  WHERE d.scope::text = 'ACCOUNT' AND d.scope_id = a.id
                    AND NOT d.renews AND d.archived_at IS NULL)) AS bundle
      FROM supply_accounts a JOIN supply_connections c USING (provider_id)
     WHERE a.id = ${accountId}`;
  return row?.bundle ?? false;
}

@Injectable()
export class SupplyDirectoryLookup {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(SUPPLY_DIRECTORY_PORT)
    private readonly directory: SupplyDirectoryPort | null,
  ) {}

  async accountNames(ids: (string | null)[]): Promise<Map<string, string>> {
    const known = [...new Set(ids.filter((id) => id !== null))];
    if (!this.directory || known.length === 0) return new Map();
    const summaries = await this.directory.accountSummaries(known);
    return new Map(summaries.map((account) => [account.id, account.displayName]));
  }

  async account(id: string): Promise<SupplyAccountSummary | null> {
    const summaries = await this.required().accountSummaries([id]);
    return summaries.find((account) => account.id === id) ?? null;
  }

  /** Every account, archived ones included. */
  accounts(): Promise<SupplyAccountSummary[]> {
    return this.required().accountSummaries();
  }

  /**
   * Accounts whose prepaid part is a bundle: it is used up and does not renew. HYBRID alone does not
   * say it, the quota that bounds the prepaid part does (read only; the capacity engine owns it).
   */
  async bundles(accounts: readonly SupplyAccountSummary[]): Promise<Set<string>> {
    const hybrid = accounts.filter(({ commercialMode }) => commercialMode === 'HYBRID');
    const bounded =
      hybrid.length === 0
        ? []
        : await this.prisma.client.supplyQuotaDefinition.findMany({
            where: {
              scope: 'ACCOUNT',
              scopeId: { in: hybrid.map(({ id }) => id) },
              renews: false,
              archivedAt: null,
            },
            select: { scopeId: true },
          });
    return new Set([
      ...accounts.filter((account) => account.commercialMode === 'BUNDLE').map(({ id }) => id),
      ...bounded.map(({ scopeId }) => scopeId),
    ]);
  }

  /** HYBRID accounts whose agreement authorizes metered use beyond the bundle, as the router asks. */
  async mayOverflow(accounts: readonly SupplyAccountSummary[]): Promise<Set<string>> {
    const hybrid = accounts.filter(({ commercialMode }) => commercialMode === 'HYBRID');
    const agreements = await Promise.all(
      [...new Set(hybrid.map(({ agreementId }) => agreementId))].map((id) => this.agreement(id)),
    );
    const authorized = new Set(
      agreements.flatMap((found) => ((found?.overflowCap ?? null) === null ? [] : [found!.id])),
    );
    return new Set(hybrid.filter((a) => authorized.has(a.agreementId)).map(({ id }) => id));
  }

  agreement(id: string): Promise<AgreementView | null> {
    return this.required().agreement(id);
  }

  async agreementExists(id: string): Promise<boolean> {
    return (await this.required().agreement(id)) !== null;
  }

  /** A reference that cannot be checked is not accepted. */
  private required(): SupplyDirectoryPort {
    if (this.directory) return this.directory;
    throw new AppError(503, 'supply_port_unavailable', 'The supply inventory is not available', {
      port: 'directory',
    });
  }
}
