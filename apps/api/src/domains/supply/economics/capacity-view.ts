// What economics asks the capacity engine. No answer is `null`, never zero.
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  SUPPLY_CAPACITY_PORT,
  type AvailabilityView,
  type OverflowState,
  type QuotaWindowView,
  type SupplyCapacityFigureDto,
  type SupplyCapacityPort,
} from '@muxai/contracts';
import { ratioBps } from '@muxai/billing';
import { describeError } from '../../../common/logging/redact.ts';
import { toBps } from './figures.ts';

@Injectable()
export class SupplyCapacityLookup {
  private readonly logger = new Logger('SupplyEconomics');

  constructor(
    @Optional()
    @Inject(SUPPLY_CAPACITY_PORT)
    private readonly port: SupplyCapacityPort | null,
  ) {}

  async availability(accountIds: readonly string[]): Promise<Map<string, AvailabilityView> | null> {
    if (!this.port) return null;
    try {
      return await this.port.availability(accountIds);
    } catch (error) {
      this.logger.error(`capacity not readable: ${describeError(error)}`);
      return null;
    }
  }

  /** Accounts without an authorized overflow are not in the answer. */
  async overflow(accountIds: readonly string[]): Promise<Map<string, OverflowState> | null> {
    if (!this.port) return null;
    try {
      return await this.port.overflow(accountIds);
    } catch (error) {
      this.logger.error(`overflow not readable: ${describeError(error)}`);
      return null;
    }
  }
}

/** The window with the least headroom: the one that limits the account. */
export const governingWindow = (view: AvailabilityView): QuotaWindowView | null =>
  view.windows.find((window) => window.definitionId === view.tightest?.definitionId) ?? null;

export const capacityFigure = (window: QuotaWindowView): SupplyCapacityFigureDto => ({
  definitionId: window.definitionId,
  unit: window.unit,
  allowance: window.allowance.toString(),
  consumed: window.consumed.toString(),
  reserved: window.reserved.toString(),
  remaining: window.available.toString(),
  utilizationBps: toBps(ratioBps(window.consumed, window.allowance)) ?? 0,
  resetsAt: window.nextResetAt,
  usageSource: window.usageSource,
  confidence: window.confidence,
  stale: window.stale,
});
