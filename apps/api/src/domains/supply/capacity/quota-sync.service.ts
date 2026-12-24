// Asks suppliers for the usage they counted, for every limit that expects such reports, and for the
// balance of every account in use. A supplier that does not answer leaves the limit to go stale,
// which is the safe side. The port calls only what the supplier documents for such questions, never
// inference.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { CLOCK, SUPPLY_CONNECTION_PORT } from '@muxai/contracts';
import type {
  Clock,
  SupplyAccountState,
  SupplyAccountSummary,
  SupplyConnectionPort,
} from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { BalanceThresholdsService } from './balance-thresholds.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { inScopes, scopeKeys } from './scope-state.ts';
import { SupplierReportsService } from './supplier-reports.service.ts';

const IN_USE: readonly SupplyAccountState[] = [
  'ACTIVE',
  'LIMITED',
  'EXPIRING',
  'DEGRADED',
  'QUOTA_EXHAUSTED',
  'AWAITING_RESET',
];
/** Members of a shared limit asked in one run until one answers. */
const MEMBERS_ASKED = 3;

@Injectable()
export class QuotaSyncService {
  private readonly logger = new Logger('SupplyQuotaSync');

  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    private readonly reports: SupplierReportsService,
    private readonly thresholds: BalanceThresholdsService,
    /** The connection port is looked up on use: routing in turn depends on this module. */
    private readonly modules: ModuleRef,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Limits whose last report has used up half of its life are asked for again. */
  async run(): Promise<{ asked: number; answered: number }> {
    const now = this.clock.now().getTime();
    const definitions = await this.prisma.client.supplyQuotaDefinition.findMany({
      where: { syncExpected: true, archivedAt: null },
      include: { windows: { where: { current: true }, select: { lastSyncAt: true } } },
      orderBy: { id: 'asc' },
    });
    const due = definitions.filter(({ windows: [window], staleAfterSeconds }) => {
      const last = window?.lastSyncAt?.getTime();
      return last === undefined || now - last >= (staleAfterSeconds ?? 0) * 500;
    });
    if (due.length === 0) return { asked: 0, answered: 0 };

    const accounts = await this.inUse();
    /** One report covers every limit of the account. */
    const outcomes = new Map<string, boolean>();
    for (const { scope, scopeId } of due) {
      const members = accounts.filter((account) =>
        scopeKeys({ ...account, accountId: account.id }).some(
          (key) => key.scope === scope && key.scopeId === scopeId,
        ),
      );
      if (members.some(({ id }) => outcomes.get(id))) continue;
      for (const member of members.filter(({ id }) => !outcomes.has(id)).slice(0, MEMBERS_ASKED)) {
        const answered = await this.ask(member);
        outcomes.set(member.id, answered);
        if (answered) break;
      }
    }
    const answers = [...outcomes.values()];
    return { asked: answers.length, answered: answers.filter(Boolean).length };
  }

  /** One account after the other; one that fails does not stop the rest. */
  async balances(): Promise<{ asked: number; answered: number }> {
    const accounts = await this.inUse();
    let answered = 0;
    for (const account of accounts) {
      const { id } = account;
      try {
        const report = (await this.isHeld(account))
          ? null
          : await this.connection().fetchBalance(id);
        const value = report?.supported ? report.value : null;
        // Without an answer the last report still counts, also one an operator has asked for.
        await this.thresholds.heed(id, value);
        if (value) answered += 1;
      } catch (error) {
        this.logger.warn(`account=${id} no balance report: ${describeError(error)}`);
      }
    }
    return { asked: accounts.length, answered };
  }

  private async inUse(): Promise<SupplyAccountSummary[]> {
    return (await this.scopes.directory().accountSummaries()).filter(
      ({ state, archivedAt }) => archivedAt === null && IN_USE.includes(state),
    );
  }

  /** A supplier that has restricted an account is not called with it, not even for figures. */
  private async isHeld(account: SupplyAccountSummary): Promise<boolean> {
    const held = await this.prisma.client.supplyEnforcementHold.count({
      where: { liftedAt: null, ...inScopes({ ...account, accountId: account.id }) },
    });
    return held > 0;
  }

  private connection(): SupplyConnectionPort {
    return this.modules.get<SupplyConnectionPort>(SUPPLY_CONNECTION_PORT, { strict: false });
  }

  private async ask(account: SupplyAccountSummary): Promise<boolean> {
    try {
      if (await this.isHeld(account)) return false;
      const connection = this.connection();
      const report = await connection.fetchQuota(account.id);
      if (!report.supported) return false;
      await this.reports.record(account.id, report.value);
      return true;
    } catch (error) {
      this.logger.warn(`account=${account.id} no usage report: ${describeError(error)}`);
      return false;
    }
  }
}
