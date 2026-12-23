// The gateway depends on billing, so billing looks the gateway's ports up on use instead of
// injecting them. Without an implementation billing takes the safe path: expired holds wait for
// an operator, and publishing a price logs that it was not checked.
import type { ModuleRef } from '@nestjs/core';
import type { UnitPrices } from '@muxai/contracts';

export const ROUTE_COST_PORT = Symbol.for('muxai.RouteCostPort');

export interface RouteCost {
  routeId: string;
  modelId: string;
  /** Supplier cost plus procurement fees now in force; `null` = unknown. */
  landedUnitCosts: UnitPrices | null;
}

export interface RouteCostPort {
  /** Enabled routes of enabled providers for these models. */
  activeRouteCosts(modelIds: string[]): Promise<RouteCost[]>;
}

export function optionalPort<T>(moduleRef: ModuleRef, token: symbol): T | null {
  try {
    return moduleRef.get<T>(token, { strict: false });
  } catch {
    return null;
  }
}
