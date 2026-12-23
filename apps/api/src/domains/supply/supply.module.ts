// Supply Orchestrator domain (Phase 2). Scaffolded by ASTRA; this file is written once.
// Each area is its own global Nest module in its own file, owned by one engineer:
//   inventory/  ORION  suppliers, agreements, plans, accounts, terms, credentials, pools  -> SUPPLY_DIRECTORY_PORT
//   capacity/   VEGA   quota engine, capacity reservations, sweeper, reconciliation       -> SUPPLY_CAPACITY_PORT
//   routing/    NOVA   sources, eligibility, policies, decisions, simulator, health       -> SUPPLY_HEALTH_PORT, SUPPLY_CONNECTION_PORT
//   economics/  TERRA  expenses, recognition, cost rates, unit economics, planning        -> SUPPLY_COST_PORT
// Areas talk to each other and to the gateway and billing domains only through the ports in
// `@muxai/contracts` (supply.ts), injected by token. Job handlers live in `jobs/<area>/` and are
// registered through JobRegistry. Raw SQL lives flat in `sql/`, one file per owner.
import { Module } from '@nestjs/common';
import { SupplyCapacityModule } from './capacity/capacity.module.ts';
import { SupplyEconomicsModule } from './economics/economics.module.ts';
import { SupplyInventoryModule } from './inventory/inventory.module.ts';
import { SupplyRoutingModule } from './routing/routing.module.ts';

@Module({
  imports: [
    SupplyInventoryModule,
    SupplyCapacityModule,
    SupplyRoutingModule,
    SupplyEconomicsModule,
  ],
})
export class SupplyDomainModule {}
