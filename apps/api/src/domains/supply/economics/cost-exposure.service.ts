// What a supply account can still cost. Operators only. Reads only.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  formatNanoUsd,
  type Clock,
  type QuotaUnit,
  type SupplyCostExposureDto,
} from '@muxai/contracts';
import { consumedUnits, prepaidRemainingValue, recognizedFixedExpense } from '@muxai/billing';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountUsageService, prepaidQuantities, sumUsage } from './account-usage.service.ts';
import { governingWindow, SupplyCapacityLookup } from './capacity-view.ts';
import { ExpenseBook } from './expense-book.ts';
import { optionalAmount } from './figures.ts';
import { SellerBalancesService } from './seller-balances.service.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

type Prepaid = NonNullable<SupplyCostExposureDto['prepaid']>;

@Injectable()
export class CostExposureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    private readonly directory: SupplyDirectoryLookup,
    private readonly usage: AccountUsageService,
    private readonly capacity: SupplyCapacityLookup,
    private readonly balances: SellerBalancesService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async forAccount(accountId: string): Promise<SupplyCostExposureDto> {
    const now = this.clock.now();
    const account = await this.directory.account(accountId);
    if (!account) throw AppError.notFound('Supply account not found');
    const db = this.prisma.client;
    const [bundles, prepaid, states, lines, balances] = await Promise.all([
      this.directory.bundles([account]),
      this.prepaid(accountId, now),
      this.capacity.overflow([accountId]),
      this.usage.lines(db, [accountId], new Date(0), new Date(now.getTime() + 1)),
      this.balances.latest([accountId]),
    ]);
    const booked = sumUsage(lines).overflow;
    const state = states?.get(accountId) ?? null;
    const taken = state && state.spentCost + state.heldCost + state.openCost;
    return {
      accountId,
      accountName: account.displayName,
      asOf: now.toISOString(),
      bundle: bundles.has(accountId),
      prepaid,
      overflow: {
        status: !states ? 'UNAVAILABLE' : state?.authorized ? 'AUTHORIZED' : 'NOT_AUTHORIZED',
        cap: optionalAmount(state?.capCost ?? null),
        spent: optionalAmount(state?.spentCost ?? null),
        held: optionalAmount(state?.heldCost ?? null),
        open: optionalAmount(state?.openCost ?? null),
        // What came in above its hold can take more than the cap: then nothing is left, not less.
        unused:
          state === null || taken === null
            ? null
            : formatNanoUsd(state.capCost > taken ? state.capCost - taken : 0n),
        periodStart: state?.periodStart ?? null,
        periodEnd: state?.periodEnd ?? null,
        booked: formatNanoUsd(booked?.cost ?? 0n),
        openRequests: booked?.openCount ?? 0,
        openExposure: formatNanoUsd(booked?.exposure ?? 0n),
      },
      balance: balances.get(accountId) ?? null,
    };
  }

  /** The running term that began last. An earlier bundle still running is in the expense book. */
  private async prepaid(accountId: string, now: Date): Promise<Prepaid | null> {
    const db = this.prisma.client;
    const term = (await this.book.terms(db, [accountId])).findLast(
      ({ start, end }) => start <= now && end > now,
    );
    if (!term) return null;
    const [entries, rate, lines] = await Promise.all([
      db.supplyExpense.findMany({ where: { termId: term.termId } }),
      db.supplyCostRate.findFirst({
        where: { termId: term.termId, validFrom: { lte: now } },
        orderBy: [{ validFrom: 'desc' }, { sequence: 'desc' }],
      }),
      this.usage.lines(db, [accountId], term.start, new Date(now.getTime() + 1)),
    ]);
    const common = {
      termId: term.termId,
      termEndsAt: term.end.toISOString(),
      unrecognizedCost: formatNanoUsd(term.landedCost - recognizedFixedExpense(entries, now)),
    };
    if (!rate) {
      return {
        ...common,
        unit: null,
        allowance: null,
        remaining: null,
        remainingSource: null,
        planningValue: null,
      };
    }
    const unit = rate.allowanceUnit as QuotaUnit;
    const left = await this.remaining(accountId, rate.allowance, unit, lines);
    return {
      ...common,
      unit,
      allowance: rate.allowance.toString(),
      remaining: left?.units.toString() ?? null,
      remainingSource: left?.source ?? null,
      planningValue:
        left &&
        formatNanoUsd(prepaidRemainingValue({ ...rate, landedCost: term.landedCost }, left.units)),
    };
  }

  private async remaining(
    accountId: string,
    allowance: bigint,
    unit: QuotaUnit,
    lines: Awaited<ReturnType<AccountUsageService['lines']>>,
  ): Promise<{ units: bigint; source: NonNullable<Prepaid['remainingSource']> } | null> {
    const used = consumedUnits(prepaidQuantities(sumUsage(lines)), unit);
    if (used !== null) {
      return { units: allowance > used ? allowance - used : 0n, source: 'METERING' };
    }
    // Only a window over the same allowance speaks for the whole term.
    const view = (await this.capacity.availability([accountId]))?.get(accountId);
    const window = view && governingWindow(view);
    if (window?.unit !== unit || window.allowance !== allowance) return null;
    const { consumed } = window;
    return { units: allowance > consumed ? allowance - consumed : 0n, source: 'CAPACITY_ENGINE' };
  }
}
