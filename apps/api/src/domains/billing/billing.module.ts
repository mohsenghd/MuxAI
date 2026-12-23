// Billing domain module. The module is global: other domains inject this domain's ports by token
// (`@Inject(BILLING_PORT)`) and never import its services or tables. The exported service classes
// are for the seed, jobs and tests, which run inside the application context.
import { Global, Module } from '@nestjs/common';
import { BILLING_PORT, ENTITLEMENT_PORT, PRICING_PORT } from '@muxai/contracts';
import { AdminPaymentsController } from './admin-payments.controller.ts';
import { AdminBillingController } from './admin/admin-billing.controller.ts';
import { AdminBillingService } from './admin/admin-billing.service.ts';
import { AdminPlansController } from './admin/admin-plans.controller.ts';
import { AdminPricingController } from './admin/admin-pricing.controller.ts';
import { AlertsService } from './alerts/alerts.service.ts';
import { ExchangeRateAlertService } from './alerts/exchange-rate-alert.service.ts';
import { WaitingHoldsAlertService } from './alerts/waiting-holds-alert.service.ts';
import { BillingController } from './billing.controller.ts';
import { BudgetsController } from './budgets/budgets.controller.ts';
import { BudgetsService } from './budgets/budgets.service.ts';
import { BillingService } from './charging/billing.service.ts';
import { QuoteService } from './charging/quote.service.ts';
import { RequestChargeService } from './charging/request-charge.service.ts';
import { ReservationsService } from './charging/reservations.service.ts';
import { REQUEST_CHARGE_PORT } from './gateway-ports.ts';
import { CorrectionsService } from './corrections/corrections.service.ts';
import { ExportsController } from './exports/exports.controller.ts';
import { ExportsService } from './exports/exports.service.ts';
import { BillingJobs } from './jobs/billing-jobs.ts';
import { CreditService } from './ledger/credit.service.ts';
import { LedgerService } from './ledger/ledger.service.ts';
import { WalletClosingService } from './ledger/wallet-closing.service.ts';
import { ReconciliationService } from './ledger/reconciliation.service.ts';
import { ManualBankTransfer, PAYMENT_PROVIDER } from './payments/payment-provider.ts';
import { PaymentsService } from './payments/payments.service.ts';
import { MinimumPriceGuard } from './pricing/minimum-price.guard.ts';
import { VolumeDiscountsService } from './pricing/volume-discounts.service.ts';
import { PriceLimitsService } from './pricing/price-limits.service.ts';
import { PricingService } from './pricing/pricing.service.ts';
import { CustomerReportsController } from './reports/customer-reports.controller.ts';
import { CustomerReportsService } from './reports/customer-reports.service.ts';
import { FinancialReportService } from './reports/financial-report.service.ts';
import { FinancialSummaryService } from './reports/financial-summary.service.ts';
import { HoldsService } from './reports/holds.service.ts';
import { WalletReportsService } from './reports/wallet-reports.service.ts';
import { ResellerCreditController } from './reseller/reseller-credit.controller.ts';
import { ResellerCreditService } from './reseller/reseller-credit.service.ts';
import { BillingSettingsService } from './settings.service.ts';
import { PRICE_LIMITS_PORT } from './supply-ports.ts';
import { EntitlementService } from './subscriptions/entitlement.service.ts';
import { PlansService } from './subscriptions/plans.service.ts';
import { SubscriptionsController } from './subscriptions/subscriptions.controller.ts';
import { SubscriptionsService } from './subscriptions/subscriptions.service.ts';

const services = [
  BillingSettingsService,
  LedgerService,
  CreditService,
  ReconciliationService,
  VolumeDiscountsService,
  MinimumPriceGuard,
  PricingService,
  PriceLimitsService,
  BudgetsService,
  QuoteService,
  ReservationsService,
  RequestChargeService,
  EntitlementService,
  BillingService,
  PlansService,
  SubscriptionsService,
  WalletClosingService,
  PaymentsService,
  CorrectionsService,
  ResellerCreditService,
  HoldsService,
  WalletReportsService,
  CustomerReportsService,
  FinancialSummaryService,
  FinancialReportService,
  ExportsService,
  AlertsService,
  ExchangeRateAlertService,
  WaitingHoldsAlertService,
  AdminBillingService,
  BillingJobs,
];

@Global()
@Module({
  controllers: [
    BudgetsController,
    BillingController,
    SubscriptionsController,
    ResellerCreditController,
    AdminPaymentsController,
    AdminPlansController,
    AdminPricingController,
    AdminBillingController,
    ExportsController,
    CustomerReportsController,
  ],
  providers: [
    ...services,
    { provide: PAYMENT_PROVIDER, useClass: ManualBankTransfer },
    { provide: BILLING_PORT, useExisting: BillingService },
    { provide: PRICING_PORT, useExisting: PricingService },
    { provide: ENTITLEMENT_PORT, useExisting: EntitlementService },
    { provide: PRICE_LIMITS_PORT, useExisting: PriceLimitsService },
    { provide: REQUEST_CHARGE_PORT, useExisting: RequestChargeService },
  ],
  exports: [
    ...services,
    BILLING_PORT,
    PRICING_PORT,
    ENTITLEMENT_PORT,
    PRICE_LIMITS_PORT,
    REQUEST_CHARGE_PORT,
  ],
})
export class BillingDomainModule {}
