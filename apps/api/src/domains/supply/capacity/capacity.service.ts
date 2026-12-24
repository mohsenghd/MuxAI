import { Injectable } from '@nestjs/common';
import type {
  AvailabilityView,
  CapacityInvariantDifference,
  CapacityReserveInput,
  CapacityReserveResult,
  CapacitySettleInput,
  CapacitySettlement,
  ManualQuotaReport,
  OverageControlGap,
  OverflowState,
  ScopeLimitsInForce,
  SupplierQuotaReport,
  SupplyCapacityPort,
} from '@muxai/contracts';
import { CapacityInvariantsService } from './capacity-invariants.service.ts';
import { CapacityReservationsService } from './capacity-reservations.service.ts';
import { CapacityViewService } from './capacity-view.service.ts';
import type { Tx } from './database.ts';
import { EnforcementHoldsService } from './enforcement-holds.service.ts';
import { OverageService } from './overage.service.ts';
import { SupplierReportsService } from './supplier-reports.service.ts';

/** The capacity engine as the other areas see it (SUPPLY_CAPACITY_PORT). */
@Injectable()
export class CapacityService implements SupplyCapacityPort {
  constructor(
    private readonly reservations: CapacityReservationsService,
    private readonly views: CapacityViewService,
    private readonly reports: SupplierReportsService,
    private readonly holds: EnforcementHoldsService,
    private readonly checks: CapacityInvariantsService,
    private readonly overage: OverageService,
  ) {}

  reserve(input: CapacityReserveInput): Promise<CapacityReserveResult> {
    return this.reservations.reserve(input);
  }
  markDispatched(reservationId: string): Promise<boolean> {
    return this.reservations.markDispatched(reservationId);
  }
  settle(input: CapacitySettleInput): Promise<CapacitySettlement> {
    return this.reservations.settle(input);
  }
  release(reservationId: string, reason: string): Promise<void> {
    return this.reservations.release(reservationId, reason);
  }
  availability(
    accountIds: readonly string[],
    options?: { modelId?: string; at?: Date },
  ): Promise<Map<string, AvailabilityView>> {
    return this.views.availability(accountIds, options);
  }
  recordSnapshot(
    accountId: string,
    report: SupplierQuotaReport | ManualQuotaReport,
  ): Promise<void> {
    return this.reports.record(accountId, report);
  }
  placeHold(input: Parameters<SupplyCapacityPort['placeHold']>[0]): Promise<string> {
    return this.holds.place(input);
  }
  async liftHold(
    holdId: string,
    review: { operatorUserId: string; reason: string },
  ): Promise<void> {
    await this.holds.lift(holdId, review);
  }
  // The contract cannot name Prisma types; these two restore the caller's client.
  heldCount(accountId: string, options: { transaction?: unknown } = {}): Promise<number> {
    return this.views.heldCount(accountId, options.transaction as Tx | undefined);
  }
  limitsInForce(
    scopes: Parameters<SupplyCapacityPort['limitsInForce']>[0],
    options: { transaction: unknown },
  ): Promise<ScopeLimitsInForce[]> {
    return this.views.limitsInForce(scopes, options.transaction as Tx);
  }
  invariants(): Promise<CapacityInvariantDifference[]> {
    return this.checks.check();
  }
  overflow(accountIds: readonly string[]): Promise<Map<string, OverflowState>> {
    return this.overage.overflow(accountIds);
  }
  overageControlGaps(
    accountIds: readonly string[],
    options: { transaction?: unknown } = {},
  ): Promise<Map<string, OverageControlGap[]>> {
    return this.overage.gaps(accountIds, options.transaction as Tx | undefined);
  }
  resolveOverflow(
    input: Parameters<SupplyCapacityPort['resolveOverflow']>[0],
    options: { transaction: unknown },
  ): Promise<void> {
    return this.overage.resolve(input, options.transaction as Tx);
  }
}
