// What economics asks the inventory: names, and whether a reference exists.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppError,
  SUPPLY_DIRECTORY_PORT,
  type AgreementView,
  type SupplyAccountSummary,
  type SupplyDirectoryPort,
} from '@muxai/contracts';

export const unknownReference = (field: string) =>
  AppError.badRequest('UNKNOWN_REFERENCE', `Unknown ${field}`, { field });

@Injectable()
export class SupplyDirectoryLookup {
  constructor(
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
