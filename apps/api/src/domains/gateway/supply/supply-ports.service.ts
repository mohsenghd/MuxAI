// The supply ports as the gateway sees them. They are looked up when they are needed, not injected:
// the gateway runs without the supply domain (then capacity-type sources are ineligible), and the
// supply areas may themselves depend on services that depend on the gateway.
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  SUPPLY_CAPACITY_PORT,
  SUPPLY_COST_PORT,
  SUPPLY_DIRECTORY_PORT,
  SUPPLY_HEALTH_PORT,
} from '@muxai/contracts';
import type {
  SupplyCapacityPort,
  SupplyCostPort,
  SupplyDirectoryPort,
  SupplyHealthPort,
} from '@muxai/contracts';
import { PRICE_LIMITS_PORT, type PriceLimitsPort } from '../../billing/supply-ports.ts';

@Injectable()
export class SupplyPorts {
  constructor(private readonly modules: ModuleRef) {}

  get directory(): SupplyDirectoryPort | null {
    return this.find(SUPPLY_DIRECTORY_PORT);
  }
  get capacity(): SupplyCapacityPort | null {
    return this.find(SUPPLY_CAPACITY_PORT);
  }
  get cost(): SupplyCostPort | null {
    return this.find(SUPPLY_COST_PORT);
  }
  get health(): SupplyHealthPort | null {
    return this.find(SUPPLY_HEALTH_PORT);
  }
  /** Of billing; only the simulator asks, a request gets its limits with the authorization. */
  get priceLimits(): PriceLimitsPort | null {
    return this.find(PRICE_LIMITS_PORT);
  }

  private find<T>(token: symbol): T | null {
    try {
      return this.modules.get<T>(token, { strict: false });
    } catch {
      return null;
    }
  }
}
