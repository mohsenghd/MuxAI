// Asks the capacity engine whether what the seller charges beyond the prepaid capacity is under
// control: excluded for bundle-only use, held on a cap where metered overflow is authorized. Refuses
// the activation when it is not, because the engine would refuse every request.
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

/**
 * What the engine says about one account; `null` = nothing is known, which is never "safe". The
 * engine leaves out an account that has no gap and is not under the bundle-only gate, so a missing
 * entry is "no gap" there (a hybrid with a cap, say), and no answer for an account under that gate.
 */
export function gapsIn(
  answers: ReadonlyMap<string, OverageControlGap[]> | null,
  connection: ConnectionFacts | null,
  accountId: string,
): OverageControlGap[] | null {
  if (!connection) return []; // no profile, so nothing the engine could judge
  return answers && (answers.get(accountId) ?? (needsOverageControl(connection) ? null : []));
}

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
    if (!connection || accountIds.length === 0) return;
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    const found = await capacity.overageControlGaps(accountIds, { transaction: tx });
    for (const accountId of accountIds) {
      const answer = gapsIn(found, connection, accountId);
      const gaps = answer ? blockingGaps(answer) : ['UNKNOWN'];
      if (gaps.length > 0)
        throw refused(action, {
          code: 'OVERAGE_CONTROL',
          params: { accountId, gaps: gaps.join(',') },
        });
    }
  }
}
