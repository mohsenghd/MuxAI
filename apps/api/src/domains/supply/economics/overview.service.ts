// The supply figures of the operator's first screen, composed through the ports.
import { Inject, Injectable } from '@nestjs/common';
import {
  CLOCK,
  DEFAULT_EXPIRY_WARNING_DAYS,
  isCapacitySupplyType,
  USAGE_CONFIDENCE,
  USAGE_SOURCES,
  type AvailabilityView,
  type Clock,
  type QuotaUnit,
  type QuotaWindowView,
  type SupplyAccountSummary,
  type SupplyOverviewDto,
} from '@muxai/contracts';
import { consumedUnits, dailyAverage, ratioBps } from '@muxai/billing';
import { PrismaService } from '../../../common/prisma.service.ts';
import { TRAILING_DAYS } from './account-economics.service.ts';
import { AccountUsageService, prepaidQuantities, sumUsage } from './account-usage.service.ts';
import { governingWindow, SupplyCapacityLookup } from './capacity-view.ts';
import {
  addFigures,
  NO_FIGURES,
  SupplyFiguresService,
  toBps,
  toResult,
  type Figures,
} from './figures.ts';
import { notInServiceReasons } from './in-service.ts';
import { ServiceFactsLookup } from './service-facts.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

const DAY_MS = 86_400_000;
const WARNING_MS = DEFAULT_EXPIRY_WARNING_DAYS[0] * DAY_MS;

interface UnitCapacity {
  unit: QuotaUnit;
  accountIds: string[];
  windows: Map<string, QuotaWindowView>;
}

/** Both lists are ordered from the strongest to the weakest. */
const weakest = <T extends string>(order: readonly T[], values: readonly T[]): T =>
  order.findLast((value) => values.includes(value)) ?? (order.at(-1) as T);

const add = (
  windows: readonly QuotaWindowView[],
  key: 'allowance' | 'consumed' | 'reserved' | 'available',
) => windows.reduce((sum, window) => sum + window[key], 0n);

@Injectable()
export class SupplyOverviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: SupplyDirectoryLookup,
    private readonly capacity: SupplyCapacityLookup,
    private readonly usage: AccountUsageService,
    private readonly figures: SupplyFiguresService,
    private readonly facts: ServiceFactsLookup,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async overview(): Promise<SupplyOverviewDto> {
    const now = this.clock.now();
    const { from, to } = this.figures.range({});
    const open = (await this.directory.accounts()).filter(
      (account) => account.archivedAt === null && isCapacitySupplyType(account.supplyType),
    );
    const agreementIds = [...new Set(open.map((account) => account.agreementId))];
    const [views, periods, facts, agreements] = await Promise.all([
      this.capacity.availability(open.map((account) => account.id)),
      this.figures.between(from, to),
      this.facts.of(open, now),
      Promise.all(agreementIds.map((id) => this.directory.agreement(id))),
    ]);
    const agreementOf = new Map(agreementIds.map((id, index) => [id, agreements[index] ?? null]));
    const service = open.map((account) => ({
      account,
      reasons: notInServiceReasons(
        account,
        agreementOf.get(account.agreementId) ?? null,
        views?.get(account.id),
        now,
        facts.get(account.id),
      ),
    }));
    const active = service.flatMap(({ account, reasons }) => (reasons.length > 0 ? [] : [account]));
    const degraded = open.filter(
      ({ id, state }) => state === 'DEGRADED' || (views?.get(id)?.holds.length ?? 0) > 0,
    );
    const units = views && byUnit(active, views);
    return {
      asOf: now.toISOString(),
      accounts: {
        active: active.length,
        notInService: service
          .filter(({ reasons }) => reasons.length > 0)
          .map(({ account, reasons }) => ({
            accountId: account.id,
            accountName: account.displayName,
            reasons,
          })),
        expiring: active.filter(
          ({ state, termEndsAt }) =>
            state === 'EXPIRING' ||
            (termEndsAt !== null && Date.parse(termEndsAt) - now.getTime() <= WARNING_MS),
        ).length,
        degraded: degraded.length,
        degradedAccountIds: degraded.map((account) => account.id),
      },
      capacity: units && {
        byUnit: units.map(({ unit, accountIds, windows: found }) => {
          const windows = [...found.values()];
          const [allowance, consumed] = [add(windows, 'allowance'), add(windows, 'consumed')];
          return {
            unit,
            accounts: accountIds.length,
            allowance: allowance.toString(),
            consumed: consumed.toString(),
            reserved: add(windows, 'reserved').toString(),
            available: add(windows, 'available').toString(),
            utilizationBps: toBps(ratioBps(consumed, allowance)),
            usageSource: weakest(
              USAGE_SOURCES,
              windows.map((w) => w.usageSource),
            ),
            confidence: weakest(
              USAGE_CONFIDENCE,
              windows.map((w) => w.confidence),
            ),
          };
        }),
        accountsWithoutQuota:
          active.length - units.reduce((sum, { accountIds }) => sum + accountIds.length, 0),
      },
      month: {
        from: from.toISOString(),
        ...toResult(
          periods.reduce<Figures>((sum, period) => addFigures(sum, period.figures), NO_FIGURES),
        ),
      },
      forecast: {
        basis: 'TRAILING_DAILY_AVERAGE',
        capacityReserve: await this.reserve(units ?? [], now),
      },
    };
  }

  private async reserve(
    units: UnitCapacity[],
    now: Date,
  ): Promise<SupplyOverviewDto['forecast']['capacityReserve']> {
    const from = new Date(now.getTime() - TRAILING_DAYS * DAY_MS);
    const lines = await this.usage.lines(
      this.prisma.client,
      units.flatMap(({ accountIds }) => accountIds),
      from,
      new Date(now.getTime() + 1),
    );
    return units.map(({ unit, accountIds, windows }) => {
      const own = lines.filter((line) => accountIds.includes(line.accountId));
      const observed = consumedUnits(prepaidQuantities(sumUsage(own)), unit);
      const available = add([...windows.values()], 'available');
      return {
        unit,
        available: available.toString(),
        averageDailyUnits:
          observed === null ? null : (dailyAverage(observed, from, now) ?? 0n).toString(),
        // From the observation itself, not from the rounded average.
        daysOfCover:
          observed === null || observed === 0n
            ? null
            : Number((available * BigInt(TRAILING_DAYS)) / observed), // non-money: days
      };
    });
  }
}

/** Every account under its tightest window; the window of a shared quota is counted once. */
function byUnit(
  accounts: SupplyAccountSummary[],
  views: Map<string, AvailabilityView>,
): UnitCapacity[] {
  const units = new Map<QuotaUnit, UnitCapacity>();
  for (const { id } of accounts) {
    const view = views.get(id);
    const window = view && governingWindow(view);
    if (!window) continue;
    const { unit } = window;
    const entry: UnitCapacity = units.get(unit) ?? { unit, accountIds: [], windows: new Map() };
    entry.accountIds.push(id);
    entry.windows.set(window.definitionId, window);
    units.set(unit, entry);
  }
  return [...units.values()].sort((a, b) => (a.unit < b.unit ? -1 : 1));
}
