// Root module. Owner: ORION. Domains register their own controllers and providers inside
// their domain module, so this file rarely changes.
import { Module } from '@nestjs/common';
import { CommonModule } from './common/common.module.ts';
import { BillingDomainModule } from './domains/billing/billing.module.ts';
import { GatewayDomainModule } from './domains/gateway/gateway.module.ts';
import { IdentityDomainModule } from './domains/identity/identity.module.ts';
import { OpsDomainModule } from './domains/ops/ops.module.ts';
import { StudioDomainModule } from './domains/studio/studio.module.ts';
import { SupplyDomainModule } from './domains/supply/supply.module.ts';

@Module({
  imports: [
    CommonModule,
    IdentityDomainModule,
    BillingDomainModule,
    GatewayDomainModule,
    StudioDomainModule,
    SupplyDomainModule,
    OpsDomainModule,
  ],
})
export class AppModule {}
