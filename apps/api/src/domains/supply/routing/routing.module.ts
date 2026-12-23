// Supply routing. Owner: NOVA. Provides and exports: SUPPLY_HEALTH_PORT, SUPPLY_CONNECTION_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';

@Global()
@Module({
  controllers: [],
  providers: [],
  exports: [],
})
export class SupplyRoutingModule {}
