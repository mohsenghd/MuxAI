// Billing domain module. The module is global: other domains inject this domain's ports by token
// (`@Inject(BILLING_PORT)`) and never import its services or tables. The exported service classes
// are for the seed, jobs and tests, which run inside the application context.
import { Global, Module } from '@nestjs/common';
import { BILLING_PORT, ENTITLEMENT_PORT, PRICING_PORT } from '@muxai/contracts';
import { notImplementedPort } from '../../common/not-implemented.ts';
import { AdminPaymentsController } from './admin-payments.controller.ts';
import { BillingController } from './billing.controller.ts';
import { BillingService } from './charging/billing.service.ts';
import { CreditService } from './ledger/credit.service.ts';
import { LedgerService } from './ledger/ledger.service.ts';
import { ReconciliationService } from './ledger/reconciliation.service.ts';
import { PaymentsService } from './payments/payments.service.ts';
import { PricingService } from './pricing/pricing.service.ts';
import { WalletReportsService } from './reports/wallet-reports.service.ts';
import { BillingSettingsService } from './settings.service.ts';

const services = [
  BillingSettingsService,
  LedgerService,
  CreditService,
  ReconciliationService,
  PricingService,
  BillingService,
  PaymentsService,
  WalletReportsService,
];

@Global()
@Module({
  controllers: [BillingController, AdminPaymentsController],
  providers: [
    ...services,
    { provide: BILLING_PORT, useExisting: BillingService },
    { provide: PRICING_PORT, useExisting: PricingService },
    // Wave 2: seats, periods and the allowance meter. Until then BillingPort refuses
    // subscription funding with NO_ACTIVE_SUBSCRIPTION before reaching this port.
    { provide: ENTITLEMENT_PORT, useValue: notImplementedPort('EntitlementPort') },
  ],
  exports: [...services, BILLING_PORT, PRICING_PORT, ENTITLEMENT_PORT],
})
export class BillingDomainModule {}
