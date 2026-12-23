// Volume discounts: a percentage off the resolved unit prices, by what the workspace has spent
// from its wallet in the current UTC month. The rate is fixed on the reservation when a request
// is authorized, so an accepted price never changes. Allowance usage is never discounted.
import { Inject, Injectable } from '@nestjs/common';
import {
  CLOCK,
  formatNanoUsd,
  parseNanoUsd,
  type Clock,
  type NanoUsd,
  type VolumeDiscountDto,
  type WorkspaceVolumeDiscountDto,
} from '@muxai/contracts';
import { addMonths, startOfUtcMonth } from '@muxai/billing';
import type { VolumeDiscountVersion } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';

export interface DiscountTier {
  minMonthlySpend: NanoUsd;
  discountBps: number;
}

@Injectable()
export class VolumeDiscountsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Discount for a request authorized now. */
  async rateFor(workspaceId: string): Promise<number> {
    const tiers = await this.tiersFor(workspaceId);
    return tiers.length === 0 ? 0 : rateAt(tiers, await this.monthlySpend(workspaceId));
  }

  /**
   * Largest discount that can apply to a price list. `null` = a list several workspaces use.
   */
  async largestFor(workspaceId: string | null): Promise<number> {
    if (workspaceId) return largest(await this.tiersFor(workspaceId));
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT ON (scope_workspace_id) id FROM volume_discount_versions
      ORDER BY scope_workspace_id, sequence DESC`;
    const versions = await this.prisma.client.volumeDiscountVersion.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    return versions.reduce((max, version) => {
      const rate = largest(readTiers(version));
      return rate > max ? rate : max;
    }, 0);
  }

  async get(workspaceId: string | null): Promise<VolumeDiscountDto> {
    const version = await this.latest(workspaceId);
    return version
      ? toVolumeDiscountDto(version)
      : { id: null, workspaceId, tiers: [], note: null, createdAt: null };
  }

  async own(workspaceId: string): Promise<WorkspaceVolumeDiscountDto> {
    const [tiers, spend] = await Promise.all([
      this.tiersFor(workspaceId),
      this.monthlySpend(workspaceId),
    ]);
    return {
      tiers: tiers.map(formatTier),
      monthlySpend: formatNanoUsd(spend),
      currentDiscountBps: rateAt(tiers, spend),
      resetAt: addMonths(startOfUtcMonth(this.clock.now()), 1).toISOString(),
    };
  }

  /** The workspace's own schedule, even an empty one, replaces the general schedule. */
  private async tiersFor(workspaceId: string): Promise<DiscountTier[]> {
    const version = (await this.latest(workspaceId)) ?? (await this.latest(null));
    return version ? readTiers(version) : [];
  }

  private latest(scopeWorkspaceId: string | null): Promise<VolumeDiscountVersion | null> {
    return this.prisma.client.volumeDiscountVersion.findFirst({
      where: { scopeWorkspaceId },
      orderBy: { sequence: 'desc' },
    });
  }

  private async monthlySpend(workspaceId: string): Promise<NanoUsd> {
    const since = startOfUtcMonth(this.clock.now());
    const [row] = await this.prisma.client.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(charged - refunded), 0)::text AS total FROM usage_records
      WHERE workspace_id = ${workspaceId} AND funding::text = 'WALLET' AND created_at >= ${since}`;
    return BigInt(row?.total ?? '0');
  }
}

export const formatTier = (tier: DiscountTier) => ({
  minMonthlySpend: formatNanoUsd(tier.minMonthlySpend),
  discountBps: tier.discountBps,
});

export function toVolumeDiscountDto(version: VolumeDiscountVersion): VolumeDiscountDto {
  return {
    id: version.id,
    workspaceId: version.scopeWorkspaceId,
    tiers: readTiers(version).map(formatTier),
    note: version.note,
    createdAt: version.createdAt.toISOString(),
  };
}

/** Written only from validated input: ascending, money as nine-digit decimal strings. */
function readTiers(version: VolumeDiscountVersion): DiscountTier[] {
  return (version.tiers as { minMonthlySpend: string; discountBps: number }[]).map((tier) => ({
    minMonthlySpend: parseNanoUsd(tier.minMonthlySpend),
    discountBps: tier.discountBps,
  }));
}

const largest = (tiers: DiscountTier[]): number => tiers.at(-1)?.discountBps ?? 0;

function rateAt(tiers: DiscountTier[], spend: NanoUsd): number {
  return tiers.findLast((tier) => tier.minMonthlySpend <= spend)?.discountBps ?? 0;
}
