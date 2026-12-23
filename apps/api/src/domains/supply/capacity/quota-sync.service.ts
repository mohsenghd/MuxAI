// Asks suppliers for the usage they counted, for every limit that expects such reports. A supplier
// that does not answer leaves the limit to go stale, which is the safe side.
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

    const accounts = (await this.scopes.directory().accountSummaries()).filter(
      ({ state, archivedAt }) => archivedAt === null && IN_USE.includes(state),
    );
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

  private async ask(account: SupplyAccountSummary): Promise<boolean> {
    try {
      const { client } = this.prisma;
      // A supplier that has restricted an account is not called with it, not even for figures.
      const held = await client.supplyEnforcementHold.count({
        where: { liftedAt: null, ...inScopes({ ...account, accountId: account.id }) },
      });
      if (held > 0) return false;
      const connection = this.modules.get<SupplyConnectionPort>(SUPPLY_CONNECTION_PORT, {
        strict: false,
      });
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
