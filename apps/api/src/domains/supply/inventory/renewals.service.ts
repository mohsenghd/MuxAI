// Renewal planning data: what ends soon, what it is likely to cost, what was renewed before. Usage
// bundles are not in it: they are bought again when they are used up, never renewed.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppError,
  formatNanoUsd,
  SUPPLY_COST_PORT,
  usdDecimalToNano,
  type ApiPage,
  type NanoUsd,
  type SupplyCostPort,
  type SupplyRenewalDto,
  type SupplyRenewalHistoryQuery,
  type SupplyRenewalQuery,
  type SupplyRenewalSummaryDto,
  type SupplyTermDto,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { bundleProviders } from './connection-facts.ts';
import { InventoryWork } from './support.ts';
import { TermsService } from './terms.service.ts';

const DAY = 86_400_000;

@Injectable()
export class RenewalsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly terms: TermsService,
    @Optional() @Inject(SUPPLY_COST_PORT) private readonly costs?: SupplyCostPort,
  ) {}

  async upcoming(query: SupplyRenewalQuery): Promise<ApiPage<SupplyRenewalDto>> {
    const ends = await this.lastTerms(query, query.cursor, query.limit + 1);
    const visible = ends.slice(0, query.limit);
    const last = ends.length > query.limit ? visible.at(-1) : undefined;
    return {
      data: await this.describe(visible.map((term) => term.id)),
      nextCursor: last
        ? Buffer.from(`${last.endsAt.getTime()}|${last.id}`).toString('base64url')
        : null,
    };
  }

  async summary(query: SupplyRenewalQuery): Promise<SupplyRenewalSummaryDto> {
    const ends = await this.lastTerms(query, undefined, null);
    const items = await this.describe(ends.map((term) => term.id));
    const known = items.flatMap(({ budget }) => (budget.usd === null ? [] : [budget.usd]));
    return {
      days: query.days,
      count: items.length,
      ended: items.filter((item) => item.daysLeft === 0).length,
      budgetUsd: formatNanoUsd(known.reduce((sum, usd) => sum + usdDecimalToNano(usd), 0n)),
      unknownBudgets: items.length - known.length,
    };
  }

  async history(query: SupplyRenewalHistoryQuery): Promise<ApiPage<SupplyTermDto>> {
    const bundles = await bundleProviders(this.work.db);
    const rows = await this.work.db.supplyTerm.findMany({
      where: {
        sequence: { gt: 1 },
        account: { providerId: { notIn: [...bundles] } },
        ...(query.accountId ? { accountId: query.accountId } : {}),
        ...afterCursor('createdAt', query.cursor),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const page = toPage(
      rows,
      query.limit,
      (row) => row.createdAt,
      (row) => row,
    );
    return { data: await this.terms.toDtos(page.data), nextCursor: page.nextCursor };
  }

  /** The last term of every account that is not archived, when it ends before the horizon. */
  private lastTerms(
    { days, supplierId }: SupplyRenewalQuery,
    cursor: string | undefined,
    limit: number | null,
  ): Promise<{ id: string; endsAt: Date }[]> {
    const horizon = new Date(this.work.now().getTime() + days * DAY);
    return this.work.db.$queryRaw<{ id: string; endsAt: Date }[]>`
      SELECT t.id, t.ends_at AS "endsAt"
      FROM supply_terms t JOIN supply_accounts a ON a.id = t.account_id
      WHERE a.archived_at IS NULL AND t.ends_at <= ${horizon}
        AND NOT EXISTS (
          SELECT 1 FROM supply_terms n WHERE n.account_id = t.account_id AND n.ends_at > t.ends_at)
        AND NOT EXISTS (
          SELECT 1 FROM supply_connections c
          WHERE c.provider_id = a.provider_id AND c.commercial_mode = 'BUNDLE')
        ${supplierId ? Prisma.sql`AND a.supplier_id = ${supplierId}` : Prisma.empty}
        ${afterEnd(cursor)}
      ORDER BY t.ends_at, t.id
      ${limit === null ? Prisma.empty : Prisma.sql`LIMIT ${limit}`}`;
  }

  private async describe(termIds: string[]): Promise<SupplyRenewalDto[]> {
    if (termIds.length === 0) return [];
    const rows = await this.work.db.supplyTerm.findMany({
      where: { id: { in: termIds } },
      include: {
        account: { include: { supplier: { select: { name: true } }, plan: true } },
      },
    });
    const landed = (await this.costs?.termLandedCosts(termIds)) ?? new Map<string, NanoUsd>();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const now = this.work.now().getTime();
    return termIds.flatMap((id) => {
      const term = byId.get(id);
      if (!term) return [];
      const { account } = term;
      const { plan } = account;
      const listPrice = plan?.listPrice?.toFixed() ?? null;
      const cost = landed.get(id) ?? 0n;
      const rate =
        plan?.currency === 'USD'
          ? '1'
          : plan?.currency === term.currency
            ? term.rateToUsd.toFixed()
            : null;
      const budget: SupplyRenewalDto['budget'] =
        cost > 0n
          ? { basis: 'LAST_LANDED_COST', usd: formatNanoUsd(cost) }
          : listPrice !== null
            ? {
                basis: 'PLAN_LIST_PRICE',
                usd: rate === null ? null : formatNanoUsd(convert(listPrice, rate)),
              }
            : { basis: 'UNKNOWN', usd: null };
      return [
        {
          accountId: account.id,
          accountName: account.displayName,
          accountState: account.state,
          supplierId: account.supplierId,
          supplierName: account.supplier.name,
          planId: account.planId,
          planName: plan?.name ?? null,
          termId: term.id,
          endsAt: term.endsAt.toISOString(),
          daysLeft: Math.max(0, Math.ceil((term.endsAt.getTime() - now) / DAY)),
          autoRenewal: account.autoRenewal,
          renewalDate: account.renewalDate?.toISOString().slice(0, 10) ?? null,
          budget,
          listPrice:
            plan && listPrice !== null ? { amount: listPrice, currency: plan.currency } : null,
        },
      ];
    });
  }
}

/** Exact, rounded up to the next nano-USD. The rate has at most twelve fraction digits. */
function convert(amount: string, rate: string): NanoUsd {
  const [whole = '0', fraction = ''] = rate.split('.');
  const scale = 10n ** 12n;
  const scaled = BigInt(whole) * scale + BigInt(fraction.padEnd(12, '0'));
  return (usdDecimalToNano(amount) * scaled + scale - 1n) / scale;
}

function afterEnd(cursor: string | undefined): Prisma.Sql {
  if (cursor === undefined) return Prisma.empty;
  const match = /^(\d{1,15})\|([\w-]{1,100})$/.exec(
    Buffer.from(cursor, 'base64url').toString('utf8'),
  );
  if (!match) throw AppError.badRequest('VALIDATION_ERROR', 'Invalid cursor');
  return Prisma.sql`AND (t.ends_at, t.id) > (${new Date(Number(match[1]))}, ${match[2]})`;
}
