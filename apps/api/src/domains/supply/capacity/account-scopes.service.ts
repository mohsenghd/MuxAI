import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AppError, SUPPLY_DIRECTORY_PORT } from '@muxai/contracts';
import type { CapacityScopes, SupplyDirectoryPort } from '@muxai/contracts';

/**
 * The directory asks this engine for held reservations and this engine asks the directory for
 * scopes, so it is looked up on use instead of being injected.
 */
@Injectable()
export class AccountScopesService {
  constructor(private readonly moduleRef: ModuleRef) {}

  directory(): SupplyDirectoryPort {
    try {
      return this.moduleRef.get<SupplyDirectoryPort>(SUPPLY_DIRECTORY_PORT, { strict: false });
    } catch {
      throw new AppError(
        503,
        'SUPPLY_DIRECTORY_UNAVAILABLE',
        'The supply directory is not available',
      );
    }
  }

  /** Never inside a transaction: the directory uses its own connection. */
  of(accountId: string): Promise<CapacityScopes | null> {
    return this.directory().capacityScopes(accountId);
  }

  async required(accountId: string): Promise<CapacityScopes> {
    const scopes = await this.of(accountId);
    if (!scopes) throw AppError.notFound('Supply account not found');
    return scopes;
  }
}
