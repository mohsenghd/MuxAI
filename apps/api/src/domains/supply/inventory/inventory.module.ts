// Supply inventory. Owner: ORION. Provides and exports: SUPPLY_DIRECTORY_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';

@Global()
@Module({
  controllers: [],
  providers: [],
  exports: [],
})
export class SupplyInventoryModule {}
