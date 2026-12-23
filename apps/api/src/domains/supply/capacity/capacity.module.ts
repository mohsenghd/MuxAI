// Supply capacity. Owner: VEGA. Provides and exports: SUPPLY_CAPACITY_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';

@Global()
@Module({
  controllers: [],
  providers: [],
  exports: [],
})
export class SupplyCapacityModule {}
