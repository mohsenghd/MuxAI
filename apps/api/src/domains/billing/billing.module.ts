// Billing domain module. Register this domain's controllers, providers and port implementations
// here; no shared file needs editing. The module is global: other domains inject this domain's
// ports by token (`@Inject(BILLING_PORT)`) and never import its services or tables.
import { Global, Module } from '@nestjs/common';
import { BILLING_PORT, ENTITLEMENT_PORT, PRICING_PORT } from '@muxai/contracts';
import { notImplementedPort } from '../../common/not-implemented.ts';

@Global()
@Module({
  imports: [],
  controllers: [],
  providers: [
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: BILLING_PORT, useValue: notImplementedPort('BillingPort') },
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: ENTITLEMENT_PORT, useValue: notImplementedPort('EntitlementPort') },
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: PRICING_PORT, useValue: notImplementedPort('PricingPort') },
  ],
  exports: [BILLING_PORT, ENTITLEMENT_PORT, PRICING_PORT],
})
export class BillingDomainModule {}
