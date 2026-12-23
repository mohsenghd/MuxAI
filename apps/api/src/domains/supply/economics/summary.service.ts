// Supply results by supplier, agreement, pool, account or model. Rows always add up to the total.
import { Injectable } from '@nestjs/common';
import {
  formatNanoUsd,
  type SupplyAccountSummary,
  type SupplyEconomicsRowDto,
  type SupplyEconomicsSummaryDto,
  type SupplyEconomicsSummaryQuery,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { SupplyFinancialsPort, SupplyFixedCost } from '../../billing/supply-ports.ts';
import { AccountUsageService } from './account-usage.service.ts';
import { AllocationsService, splitCost } from './allocations.service.ts';
import {
  addFigures,
  NO_FIGURES,
  SupplyFiguresService,
  toResult,
  usageFigures,
  type AccountPeriod,
  type Figures,
} from './figures.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

type Line = Pick<SupplyEconomicsRowDto, 'line' | 'key' | 'label'>;
const group = (key: string, label: string | null): Line => ({ line: 'GROUP', key, label });
const NOT_ATTRIBUTED: Line = { line: 'NOT_ATTRIBUTED', key: null, label: null };
const UNUSED: Line = { line: 'UNUSED_CAPACITY', key: null, label: null };

@Injectable()
export class SupplySummaryService implements SupplyFinancialsPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly figures: SupplyFiguresService,
    private readonly usage: AccountUsageService,
    private readonly allocations: AllocationsService,
    private readonly directory: SupplyDirectoryLookup,
  ) {}

  async summary(query: SupplyEconomicsSummaryQuery): Promise<SupplyEconomicsSummaryDto> {
    const { groupBy } = query;
    const { from, to } = this.figures.range(query);
    const [periods, accounts, capacityComparison] = await Promise.all([
      this.figures.between(from, to),
      this.directory.accounts(),
      this.usage.capacityComparison(this.prisma.client, null, from, to),
    ]);
    const parts =
      groupBy === 'model'
        ? await this.byModel(periods, to)
        : await this.byOwner(periods, groupBy, new Map(accounts.map((a) => [a.id, a])));

    const rows = new Map<string, { of: Line; figures: Figures }>();
    let totals: Figures = NO_FIGURES;
    for (const { of, figures } of parts) {
      const key = `${of.line}:${of.key ?? ''}`;
      rows.set(key, { of, figures: addFigures(rows.get(key)?.figures ?? NO_FIGURES, figures) });
      totals = addFigures(totals, figures);
    }
    return {
      groupBy,
      from: from.toISOString(),
      to: to.toISOString(),
      totals: {
        ...toResult(totals),
        purchaseCost: formatNanoUsd(periods.reduce((sum, p) => sum + p.inService.purchase, 0n)),
        landedCost: formatNanoUsd(periods.reduce((sum, p) => sum + p.inService.landed, 0n)),
      },
      capacityComparison,
      rows: [...rows.values()]
        .sort((a, b) => {
          const named = Number(b.of.line === 'GROUP') - Number(a.of.line === 'GROUP'); // non-money: order
          if (named !== 0) return named;
          if (a.figures.revenue !== b.figures.revenue)
            return a.figures.revenue < b.figures.revenue ? 1 : -1;
          return (a.of.key ?? '') < (b.of.key ?? '') ? -1 : 1;
        })
        .map(({ of, figures }) => ({
          ...of,
          ...toResult(
            figures,
            groupBy === 'model' && of.line === 'GROUP' ? 'BEFORE_UNUSED_CAPACITY_COST' : 'FULL',
          ),
        })),
    };
  }

  async costBetween(from: Date, to: Date): Promise<SupplyFixedCost> {
    const periods = (await this.figures.between(from, to)).filter(
      ({ figures, invoiced }) => figures.recognized !== 0n || invoiced !== 0n,
    );
    const names = await this.directory.accountNames(periods.map((p) => p.accountId));
    const result: SupplyFixedCost = { fixed: 0n, invoicedFees: 0n, accounts: [] };
    const ofAgreements = { fixed: 0n, invoicedFees: 0n };
    for (const { accountId, figures, invoiced } of periods) {
      result.fixed += figures.recognized;
      result.invoicedFees += invoiced;
      if (accountId === null) {
        ofAgreements.fixed += figures.recognized;
        ofAgreements.invoicedFees += invoiced;
      } else {
        result.accounts.push(costRow(accountId, names, figures.recognized, invoiced));
      }
    }
    if (ofAgreements.fixed !== 0n || ofAgreements.invoicedFees !== 0n)
      result.accounts.push(costRow(null, names, ofAgreements.fixed, ofAgreements.invoicedFees));
    return result;
  }

  private async byOwner(
    periods: AccountPeriod[],
    groupBy: 'supplier' | 'agreement' | 'pool' | 'account',
    accounts: Map<string, SupplyAccountSummary>,
  ): Promise<{ of: Line; figures: Figures }[]> {
    const suppliers = new Map([...accounts.values()].map((a) => [a.supplierId, a.supplierName]));
    return Promise.all(
      periods.map(async ({ accountId, agreementId, figures }) => {
        const account = accountId === null ? undefined : accounts.get(accountId);
        const owner = account?.agreementId ?? agreementId;
        let of: Line = NOT_ATTRIBUTED;
        if (groupBy === 'account') {
          if (accountId !== null) of = group(accountId, account?.displayName ?? null);
        } else if (groupBy === 'agreement') {
          if (owner !== null) of = group(owner, null);
        } else if (groupBy === 'supplier') {
          const supplierId =
            account?.supplierId ??
            (owner === null ? null : (await this.directory.agreement(owner))?.supplierId);
          if (supplierId) of = group(supplierId, suppliers.get(supplierId) ?? null);
        } else if (account) {
          // An account in several pools has one cost: it is shown once, not in each pool.
          const [pool, ...others] = account.poolIds;
          of =
            pool === undefined
              ? { line: 'NO_POOL', key: null, label: null }
              : others.length > 0
                ? { line: 'SEVERAL_POOLS', key: null, label: null }
                : group(pool, null);
        }
        return { of, figures };
      }),
    );
  }

  /** Splits the fixed cost of every account over its models exactly as a month is closed. */
  private async byModel(
    periods: AccountPeriod[],
    to: Date,
  ): Promise<{ of: Line; figures: Figures }[]> {
    const units = await this.allocations.unitsAt(this.prisma.client, to);
    return periods.flatMap(({ accountId, usage, figures, invoiced }) => {
      const loose = { ...NO_FIGURES, paid: figures.paid, incremental: invoiced };
      if (accountId === null) {
        return [{ of: NOT_ATTRIBUTED, figures: { ...loose, recognized: figures.recognized } }];
      }
      const split = splitCost(figures.recognized, usage, units.get(accountId) ?? 'TOKENS_TOTAL');
      return [
        ...usage.map((line) => ({ of: group(line.modelId, null), figures: usageFigures([line]) })),
        ...split.lines.map((line) => ({
          of: group(line.modelId, null),
          figures: { ...NO_FIGURES, recognized: line.allocatedCost },
        })),
        ...(split.unusedCapacityCost !== 0n
          ? [{ of: UNUSED, figures: { ...NO_FIGURES, recognized: split.unusedCapacityCost } }]
          : []),
        ...(loose.paid !== 0n || invoiced !== 0n ? [{ of: NOT_ATTRIBUTED, figures: loose }] : []),
      ];
    });
  }
}

const costRow = (
  accountId: string | null,
  names: Map<string, string>,
  fixed: bigint,
  invoiced: bigint,
): SupplyFixedCost['accounts'][number] => ({
  accountId,
  accountName: accountId === null ? null : (names.get(accountId) ?? null),
  fixedCapacityCost: formatNanoUsd(fixed),
  invoicedUsageFees: formatNanoUsd(invoiced),
});
