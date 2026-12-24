// Asks the capacity engine whether bundle-only use of an account is assured, and refuses the
// activation when it is not.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  SUPPLY_CAPACITY_PORT,
  type OverageControlGap,
  type SupplyCapacityPort,
} from '@muxai/contracts';
import { needsOverageControl, type ConnectionFacts } from './connection-facts.ts';
import { refused, requirePort, type Tx } from './support.ts';

/** Shown as a standing warning: MuxAI's own count is then the only evidence. */
const WARNINGS: readonly OverageControlGap[] = ['NO_SUPPLIER_USAGE_REPORT'];
export const blockingGaps = (gaps: readonly OverageControlGap[]): OverageControlGap[] =>
  gaps.filter((gap) => !WARNINGS.includes(gap));

@Injectable()
export class OverageControlService {
  constructor(
    @Optional()
    @Inject(SUPPLY_CAPACITY_PORT)
    private readonly capacity?: SupplyCapacityPort,
  ) {}

  /** `null` = no answer, which is never "safe". */
  async gapsOf(accountIds: readonly string[]): Promise<Map<string, OverageControlGap[]> | null> {
    try {
      return (await this.capacity?.overageControlGaps(accountIds)) ?? null;
    } catch {
      return null;
    }
  }

  /** The caller holds the row of the account or the provider. */
  async assertControlled(
    tx: Tx,
    action: string,
    connection: ConnectionFacts | null,
    accountIds: readonly string[],
  ): Promise<void> {
    if (!needsOverageControl(connection) || accountIds.length === 0) return;
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    const found = await capacity.overageControlGaps(accountIds, { transaction: tx });
    for (const accountId of accountIds) {
      // The gate covers these accounts, so it has an answer for each: without one nothing is known.
      const answer = found.get(accountId);
      const gaps = answer ? blockingGaps(answer) : ['UNKNOWN'];
      if (gaps.length > 0)
        throw refused(action, {
          code: 'OVERAGE_CONTROL',
          params: { accountId, gaps: gaps.join(',') },
        });
    }
  }
}
