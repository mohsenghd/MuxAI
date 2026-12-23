// Every call the seed makes into the billing domain. Money moves only through these services.
import type { INestApplicationContext } from '@nestjs/common';
import type { PaymentDto, SessionPrincipal, UnitPrices } from '@muxai/contracts';
import { ReconciliationService } from '../../billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../billing/payments/payments.service.ts';
import { PricingService } from '../../billing/pricing/pricing.service.ts';
import { WalletReportsService } from '../../billing/reports/wallet-reports.service.ts';
import { BillingSettingsService } from '../../billing/settings.service.ts';

export function billingAdapter(app: INestApplicationContext) {
  const settings = app.get(BillingSettingsService, { strict: false });
  const pricing = app.get(PricingService, { strict: false });
  const payments = app.get(PaymentsService, { strict: false });
  const reports = app.get(WalletReportsService, { strict: false });
  const reconciliation = app.get(ReconciliationService, { strict: false });

  async function allPages<T>(load: (cursor: string | undefined) => Promise<{ data: T[]; nextCursor: string | null }>) {
    const rows: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await load(cursor);
      rows.push(...page.data);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return rows;
  }

  return {
    /** Only while nobody has ever changed the settings, so operator edits survive restarts. */
    async setInitialTax(operator: SessionPrincipal, taxBps: number): Promise<void> {
      const current = await settings.get();
      if (current.updatedByUserId === null && current.taxBps !== taxBps) {
        await settings.update(operator, { taxBps });
      }
    },
    /** Publishes only for models that never had a public price (including withdrawn ones). */
    async ensurePublicPrice(operator: SessionPrincipal, modelId: string, prices: UnitPrices): Promise<void> {
      const existing = await pricing.current({ scope: 'PUBLIC' }, [modelId]);
      if (existing.length > 0) return;
      await pricing.publishPublicPrice(operator, { modelId, prices, note: 'demo seed' });
    },
    listPayments: (principal: SessionPrincipal): Promise<PaymentDto[]> =>
      allPages((cursor) => payments.list(principal, { limit: 100, ...(cursor ? { cursor } : {}) })),
    createPayment: (principal: SessionPrincipal, amountToman: string) =>
      payments.create(principal, { purpose: 'TOPUP', amountToman }),
    submitPayment: (principal: SessionPrincipal, id: string, reference: string) =>
      payments.submit(principal, id, reference),
    approvePayment: (operator: SessionPrincipal, id: string) => payments.approve(operator, id),
    rejectPayment: (operator: SessionPrincipal, id: string, reason: string) => payments.reject(operator, id, reason),
    async usedRequestIds(principal: SessionPrincipal): Promise<Set<string>> {
      const rows = await allPages((cursor) => reports.usage(principal, { limit: 100, ...(cursor ? { cursor } : {}) }));
      return new Set(rows.map((row) => row.requestId));
    },
    wallet: (principal: SessionPrincipal) => reports.wallet(principal),
    reconcile: () => reconciliation.findDifferences(),
  };
}
