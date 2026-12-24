// The gate, the confirmations and the caps as the console shows them.
import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, formatNanoUsd as money } from '@muxai/contracts';
import type {
  AllowedAction,
  ApiPage,
  Clock,
  OverflowCapDto,
  OverflowCapQuery,
  SupplyOverageDto,
} from '@muxai/contracts';
import type { SupplyOverageControl } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { AuthorsService } from './authors.service.ts';
import { BalanceThresholdsService } from './balance-thresholds.service.ts';
import { confirmationDto, overflowCapDto } from './capacity.dto.ts';
import { OverageService, sellerSide } from './overage.service.ts';
import { readCaps } from './overflow.ts';
import { paging, toPage } from './paging.ts';

@Injectable()
export class OverageViewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    private readonly authors: AuthorsService,
    private readonly overage: OverageService,
    private readonly thresholds: BalanceThresholdsService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** The entry of each kind that counts. */
  async newest(accountId: string): Promise<SupplyOverageControl[]> {
    return (await sellerSide(this.prisma.client, accountId, null)).controls;
  }

  async of(accountId: string): Promise<SupplyOverageDto> {
    const scopes = await this.scopes.required(accountId);
    const facts = (await this.scopes.directory().overageFacts([accountId])).get(accountId);
    const gaps = (await this.overage.gaps([accountId])).get(accountId);
    const controls = await this.newest(accountId);
    const authorized = facts?.commercialMode === 'HYBRID' ? facts.overflowCap : null;
    const caps = authorized === null ? [] : await readCaps(this.prisma.client, scopes, authorized);
    const authorOf = await this.authors.of([
      ...controls.map((row) => row.createdByUserId),
      ...caps.map(({ row }) => row?.createdByUserId ?? null),
    ]);
    const now = this.clock.now();
    const action = (name: string, code: string | null): AllowedAction => ({
      action: name,
      allowed: code === null,
      ...(code === null ? {} : { disabledReason: { code } }),
    });
    const withdrawable = (kind: SupplyOverageControl['kind']): string | null =>
      controls.some((row) => row.kind === kind && row.inForce) ? null : 'NOTHING_TO_WITHDRAW';
    const hardStop = facts?.supplierHardStopAvailable ? null : 'HARD_STOP_NOT_DOCUMENTED';
    return {
      accountId,
      underGate: gaps !== undefined,
      gaps: gaps ?? [],
      confirmations: controls.map((row) =>
        confirmationDto(row, row.id, authorOf(row.createdByUserId)!, now),
      ),
      // Before the first overflow the agreement has no counters, only its figure.
      caps: caps.flatMap(({ row, limit }) =>
        row ? [overflowCapDto(row, limit, authorOf(row.createdByUserId), now)] : [],
      ),
      agreementCap: authorized === null ? null : money(authorized),
      balanceThresholds: await this.thresholds.list(accountId),
      allowedActions: [
        action('confirm_hard_stop', facts ? hardStop : 'NO_SUPPLIER_PROFILE'),
        action('confirm_balance', facts ? null : 'NO_SUPPLIER_PROFILE'),
        action('withdraw_hard_stop', withdrawable('HARD_STOP_ENABLED')),
        action('withdraw_balance', withdrawable('SELLER_BALANCE')),
        action('set_cap', authorized === null ? 'OVERFLOW_NOT_AUTHORIZED' : null),
      ],
    };
  }

  async caps(query: OverflowCapQuery): Promise<ApiPage<OverflowCapDto>> {
    const rows = await this.prisma.client.supplyOverflowCap.findMany({
      where: {
        ...(query.scope ? { scope: query.scope } : {}),
        ...(query.scopeId ? { scopeId: query.scopeId } : {}),
        ...(query.includeArchived ? {} : { archivedAt: null }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...paging(query),
    });
    const figures = new Map<string, bigint | null>();
    const agreements = rows.filter(({ scope }) => scope === 'AGREEMENT');
    for (const { scopeId } of agreements) {
      const agreement = await this.scopes.directory().agreement(scopeId);
      const approved = agreement?.status === 'APPROVED';
      figures.set(scopeId, approved ? (agreement.overflowCap ?? null) : null);
    }
    const authorOf = await this.authors.of(rows.map((row) => row.createdByUserId));
    const now = this.clock.now();
    return toPage(rows, query.limit, (row) =>
      overflowCapDto(
        row,
        row.capCost ?? figures.get(row.scopeId) ?? null,
        authorOf(row.createdByUserId),
        now,
      ),
    );
  }
}
