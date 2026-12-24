// What other supply areas ask about balances sellers reported.
import type { SupplierBalanceReport } from '@muxai/contracts';

export const SUPPLY_BALANCE_PORT = Symbol.for('muxai.supply.SupplyBalancePort');

export interface SupplyBalancePort {
  /**
   * Stores a report as received. The same report (account and `reportedAt`) is stored once.
   * Refused with 400 INVALID_BALANCE_REPORT when an amount is no decimal or a currency repeats.
   */
  record(
    accountId: string,
    report: SupplierBalanceReport,
    options?: { transaction?: unknown },
  ): Promise<{ recorded: boolean }>;
  /**
   * The newest report of each account; an account without one is left out. Inside a transaction pass
   * its handle: the read then takes no second connection and sees what the transaction wrote.
   */
  latest(
    accountIds: readonly string[],
    options?: { transaction?: unknown },
  ): Promise<Map<string, SupplierBalanceReport>>;
}
