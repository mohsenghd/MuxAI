// Every call the seed makes into the billing domain. Money moves only through these services.
import type { INestApplicationContext } from '@nestjs/common';
import {
  parseNanoUsd,
  type CreateTransferRequest,
  type PaymentDto,
  type PlanInput,
  type SessionPrincipal,
  type UnitPrices,
} from '@muxai/contracts';
import { BudgetsService } from '../../billing/budgets/budgets.service.ts';
import { ReconciliationService } from '../../billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../billing/payments/payments.service.ts';
import { PricingService } from '../../billing/pricing/pricing.service.ts';
import { WalletReportsService } from '../../billing/reports/wallet-reports.service.ts';
import { ResellerCreditService } from '../../billing/reseller/reseller-credit.service.ts';
import { BillingSettingsService, type BillingSettingsPatch } from '../../billing/settings.service.ts';
import { PlansService } from '../../billing/subscriptions/plans.service.ts';
import { SubscriptionsService } from '../../billing/subscriptions/subscriptions.service.ts';

export function billingAdapter(app: INestApplicationContext) {
  const settings = app.get(BillingSettingsService, { strict: false });
  const pricing = app.get(PricingService, { strict: false });
  const payments = app.get(PaymentsService, { strict: false });
  const reports = app.get(WalletReportsService, { strict: false });
  const reconciliation = app.get(ReconciliationService, { strict: false });

  const plans = app.get(PlansService, { strict: false });
  const subscriptions = app.get(SubscriptionsService, { strict: false });
  const budgets = app.get(BudgetsService, { strict: false });
  const reseller = app.get(ResellerCreditService, { strict: false });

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

    /** Only the groups nobody has filled in, so operator edits survive restarts. */
    async setInitialParties(
      operator: SessionPrincipal,
      seller: BillingSettingsPatch,
      payee: BillingSettingsPatch,
    ): Promise<void> {
      const current = await settings.get();
      const empty = (group: BillingSettingsPatch) =>
        (Object.keys(group) as (keyof BillingSettingsPatch)[]).every((key) => current[key] === null);
      const patch = { ...(empty(seller) ? seller : {}), ...(empty(payee) ? payee : {}) };
      if (Object.keys(patch).length > 0) await settings.update(operator, patch);
    },

    async ensurePlan(operator: SessionPrincipal, input: PlanInput) {
      const existing = (await plans.listForOperator()).find((plan) => plan.name === input.name);
      if (!existing) return plans.create(operator, input);
      // Earlier seeds created the plan without tools. Only that untouched first version is
      // upgraded (as a new version), so an operator's own edits are never overwritten.
      if (existing.version === 1 && existing.tools.length === 0 && input.tools.length > 0) {
        return plans.update(operator, existing.id, input);
      }
      return existing;
    },
    listSubscriptions: (principal: SessionPrincipal) => subscriptions.list(principal),
    async checkout(principal: SessionPrincipal, planId: string): Promise<void> {
      await subscriptions.checkout(principal, { planId, interval: 'MONTHLY' });
    },
    assignSeat: (principal: SessionPrincipal, id: string, seatId: string, userId: string) =>
      subscriptions.assignSeat(principal, id, seatId, userId),

    listBudgets: (principal: SessionPrincipal) => budgets.list(principal),
    async setMonthlyBudget(
      principal: SessionPrincipal,
      target: { scope: 'WORKSPACE' } | { scope: 'MEMBER'; userId: string },
      limitUsd: string,
    ): Promise<void> {
      await budgets.set(principal, target, { limit: parseNanoUsd(limitUsd), period: 'MONTHLY' });
    },

    listTransfers: async (principal: SessionPrincipal) =>
      allPages((cursor) => reseller.listTransfers(principal, { limit: 100, ...(cursor ? { cursor } : {}) })),
    transfer: (principal: SessionPrincipal, input: CreateTransferRequest) => reseller.transfer(principal, input),
    reconcile: () => reconciliation.findDifferences(),
  };
}
