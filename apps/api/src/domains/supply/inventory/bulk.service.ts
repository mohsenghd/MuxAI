// Operations on many accounts. Each row is its own transaction with its own audit entry.
import { Injectable } from '@nestjs/common';
import type { Principal, SupplyBulk, SupplyBulkResultDto } from '@muxai/contracts';
import { AccountsService } from './accounts.service.ts';
import { PoolsService } from './pools.service.ts';
import { rowFailure } from './support.ts';

@Injectable()
export class BulkService {
  constructor(
    private readonly accounts: AccountsService,
    private readonly pools: PoolsService,
  ) {}

  async run(principal: Principal, input: SupplyBulk): Promise<SupplyBulkResultDto> {
    const rows: SupplyBulkResultDto['rows'] = [];
    for (const [row, id] of input.accountIds.entries()) {
      try {
        await this.apply(principal, id, input);
        rows.push({ row, ok: true, id });
      } catch (error) {
        rows.push({ row, ok: false, id, ...rowFailure(error) });
      }
    }
    const succeeded = rows.filter((row) => row.ok).length;
    return { succeeded, failed: rows.length - succeeded, rows };
  }

  private async apply(principal: Principal, id: string, input: SupplyBulk): Promise<unknown> {
    switch (input.action) {
      case 'enable_routing':
        return this.accounts.setRouting(principal, id, true);
      case 'disable_routing':
        return this.accounts.setRouting(principal, id, false);
      case 'add_to_pool':
        return this.pools.setMember(principal, input.poolId, id, {
          weight: input.weight,
          priority: input.priority,
          enabled: true,
        });
      case 'remove_from_pool':
        return this.pools.removeMember(principal, input.poolId, id);
      case 'transition':
        return this.accounts.transition(principal, id, input);
      case 'archive':
        return this.accounts.archive(principal, id, input.reason);
      case 'set_warning_days':
        return this.accounts.update(principal, id, { warningDays: input.warningDays });
    }
  }
}
