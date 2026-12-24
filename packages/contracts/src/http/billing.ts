// HTTP DTOs of the billing domain. File owner: TERRA (extend freely; ASTRA reviews).
// Responses are { data } unless marked "page" (?cursor&limit -> { data, nextCursor }).
// Money is a USD string with nine fraction digits (requests may use fewer);
// TOMAN amounts are whole-number strings.
// Every POST with an `idempotencyKey` may be repeated safely: same key + same content returns the
// original result, same key + different content is 409 IDEMPOTENCY_KEY_REUSED. The UI should
// create one key (crypto.randomUUID()) per opened dialog, not per click.
//
// Usage and reports (any member; a MEMBER sees only their own rows)
//   GET    /api/billing/overview                       -> BillingOverviewDto (wallet-funded usage)
//   GET    /api/billing/usage?from&to                  page of UsageRecordDto
//   GET    /api/billing/holds                          -> CreditHoldsDto (held until reviewed)
//   GET    /api/billing/reports/usage?groupBy=day|member|api_key|model&from&to  -> UsageReportDto
//   GET    /api/billing/reports/subscriptions?from&to  -> SubscriptionUsageReportDto
//   GET    /api/billing/reports/credit-allocations?from&to  -> CreditAllocationsDto
// Workspace ADMIN
//   GET    /api/billing/reports/usage/export           CSV download, same query as the report
//   GET    /api/billing/reports/subscriptions/export   CSV download
//   GET    /api/billing/wallet                         -> WalletDto
//   GET    /api/billing/transactions?from&to           page of LedgerTransactionDto
//   GET    /api/billing/volume-discount                -> WorkspaceVolumeDiscountDto
//   GET    /api/billing/exports/:kind?from&to          CSV download, kind = transactions|usage|payments
//   GET    /api/billing/lots                           -> CreditLotDto[] (credit left, by kind and expiry)
//   GET    /api/billing/payments?from&to               page of PaymentDto (a reseller's purchase history too)
//   POST   /api/billing/payments                       createPaymentRequestSchema -> PaymentDetailsDto
//   GET    /api/billing/payments/:id                   -> PaymentDetailsDto (adds seller and payee: where to pay)
//   GET    /api/billing/payments/:id/invoice           -> InvoiceDto (printable pro forma)
//   POST   /api/billing/payments/:id/proof             multipart/form-data, one file field "file":
//          PDF, PNG or JPEG up to 5 MB -> PaymentDto. Allowed while REQUESTED or SUBMITTED; replaces.
//   GET    /api/billing/payments/:id/proof             file download
//   POST   /api/billing/payments/:id/submit            submitPaymentRequestSchema -> PaymentDto
//
// Budgets: spending caps on the one workspace wallet (ADMIN). Setting a cap moves no money.
// The cap of an API key is configured on the key (/api/workspaces/current/api-keys).
//   GET    /api/billing/budgets                        -> BudgetsDto
//   PUT    /api/billing/budgets/workspace              setBudgetRequestSchema -> BudgetsDto
//   DELETE /api/billing/budgets/workspace              -> BudgetsDto
//   PUT    /api/billing/budgets/members/:userId        setBudgetRequestSchema -> BudgetsDto
//   DELETE /api/billing/budgets/members/:userId        -> BudgetsDto
//   GET    /api/billing/budgets/me (any member)        -> BudgetDto | null
//
// Subscriptions (ADMIN unless noted)
//   GET    /api/subscriptions/allowance (any member)   -> SubscriptionAllowanceDto | null (null = no active seat)
//   GET    /api/subscriptions/plans (any member)       -> PlanDto[] (plans on sale)
//   GET    /api/subscriptions                          -> SubscriptionDto[]
//   POST   /api/subscriptions                          createSubscriptionRequestSchema -> SubscriptionCheckoutDto
//          Pay `payment` like a top-up (submit reference -> operator approves -> ACTIVE).
//   GET    /api/subscriptions/:id                      -> SubscriptionDto
//   POST   /api/subscriptions/:id/renew                renewSubscriptionRequestSchema -> SubscriptionCheckoutDto
//   POST   /api/subscriptions/:id/cancel               -> SubscriptionDto. ACTIVE: ends at `endsAt`, no
//          renewal. PENDING_PAYMENT: cancelled now (409 PAYMENT_UNDER_REVIEW once a reference is submitted).
//   POST   /api/subscriptions/:id/seats/:seatId/assign assignSeatRequestSchema -> SubscriptionDto
//   POST   /api/subscriptions/:id/seats/:seatId/unassign -> SubscriptionDto
//          The seat's consumption in the current period stays with the seat.
//
// Reseller (ADMIN of a reseller workspace). Customer list and onboarding: /api/reseller/customers.
//   GET    /api/reseller/credit                        -> ResellerCreditDto (balance, distributable, customers)
//   GET    /api/reseller/credit/customers/:id/usage    -> ResellerCustomerUsageDto (aggregates only)
//   GET    /api/reseller/credit/customers/:id/exports/:kind?from&to  CSV of a linked customer, without
//          users, API keys, request IDs and bank references
//   GET    /api/reseller/credit/transfers              page of TransferDto
//   POST   /api/reseller/credit/transfers              createTransferRequestSchema -> TransferDto
//
// Operator: payments and plans
//   GET    /api/admin/payments?status                  page of AdminPaymentDto
//   POST   /api/admin/payments/:id/approve             -> AdminPaymentDto (idempotent)
//   POST   /api/admin/payments/:id/reject              rejectPaymentRequestSchema -> AdminPaymentDto
//   GET    /api/admin/payments/:id/invoice             -> InvoiceDto
//   GET    /api/admin/payments/:id/proof               file download
//   POST   /api/admin/payments/:id/refund              refundRequestSchema -> AdminTransactionDto. TOPUP: unspent
//          credit of that payment. SUBSCRIPTION: only after immediate cancellation, unused time.
//   GET    /api/admin/plans                            -> AdminPlanDto[]
//   POST   /api/admin/plans                            planInputSchema -> AdminPlanDto
//   PUT    /api/admin/plans/:id                        planInputSchema -> AdminPlanDto (new version; running
//          subscriptions keep the version they bought)
//   POST   /api/admin/plans/:id/status                 planStatusRequestSchema -> AdminPlanDto
//   GET    /api/admin/subscriptions?workspaceId&status page of AdminSubscriptionDto
//   POST   /api/admin/subscriptions/:id/cancel         reasonRequestSchema -> AdminSubscriptionDto (ends now)
//
// Operator: pricing and settings
//   GET    /api/admin/pricing/current?scope&workspaceId -> AdminPriceDto[] (in force now, one per model)
//   GET    /api/admin/pricing/history?modelId&scope&workspaceId  page of AdminPriceDto
//   POST   /api/admin/pricing                          publishPriceRequestSchema -> AdminPriceDto
//   POST   /api/admin/pricing/withdraw                 withdrawPriceRequestSchema -> AdminPriceDto
//          A withdrawn WORKSPACE or RESELLER price falls back to the next list; PUBLIC: not sold.
//   PUT    /api/admin/pricing/models/:modelId/margin   setModelMarginRequestSchema -> AdminPriceDto
//          Publishing below the minimum price of an active route: 409 PRICE_BELOW_MINIMUM
//          (details.violations) unless overrideMinimumPrice is set with a note.
//   GET    /api/admin/pricing/volume-discounts?workspaceId -> VolumeDiscountDto (that scope's own schedule)
//   POST   /api/admin/pricing/volume-discounts         publishVolumeDiscountRequestSchema -> VolumeDiscountDto
//   GET    /api/admin/billing/settings                 -> BillingSettingsDto
//   PATCH  /api/admin/billing/settings                 updateBillingSettingsRequestSchema -> BillingSettingsDto
//          Includes seller and payee (bank) details, the validity of the exchange rate and alerts. Unset fields are null: show "not configured".
//
// Operator: credit and corrections (each is a new ledger transaction; nothing is edited)
//   GET    /api/admin/billing/wallets/:workspaceId     -> AdminWalletDto
//   GET    /api/admin/billing/transactions?workspaceId page of AdminTransactionDto
//   POST   /api/admin/billing/grants                   createGrantRequestSchema -> AdminTransactionDto
//   POST   /api/admin/billing/adjustments              createAdjustmentRequestSchema -> AdminTransactionDto
//   POST   /api/admin/billing/reversals                createReversalRequestSchema -> AdminTransactionDto
//          Reverses the unspent part of a PAYMENT, GRANT or TRANSFER.
//   POST   /api/admin/billing/usage/:id/refund         refundRequestSchema -> AdminTransactionDto
//   GET    /api/admin/billing/summary?from&to&workspaceId -> FinancialSummaryDto
//   GET    /api/admin/billing/closed-wallets            -> ClosedWalletDto[] (credit of deleted workspaces)
//   GET    /api/admin/billing/report?groupBy&from&to&workspaceId -> FinancialReportDto (up to 366 days)
//   GET    /api/admin/billing/report/export            CSV download, same query as the report
//   GET    /api/admin/billing/exports/:kind?workspaceId&from&to  CSV download
//
// Operator: reconciliation
//   GET    /api/admin/billing/reconciliation           -> LedgerCheckDto (runs the invariant query)
//   GET    /api/admin/billing/reconciliation/holds     page of ReconciliationHoldDto
//   POST   /api/admin/billing/reconciliation/holds/:id/resolve  resolveHoldRequestSchema -> ResolvedDto
//   GET    /api/admin/billing/reconciliation/usage     page of ReconciliationUsageDto
//   POST   /api/admin/billing/reconciliation/usage/:id/resolve  resolveUsageRequestSchema -> ResolvedDto
//
// Error codes
//   400 VALIDATION_ERROR, INVALID_CURSOR, INVALID_AMOUNT, INVALID_BANK_REFERENCE, INVALID_PROOF_FILE,
//       INVALID_BILLING_SETTINGS, INVALID_TARGET_MARGIN, NOT_A_MEMBER
//   402 INSUFFICIENT_CREDIT, ALLOWANCE_EXHAUSTED (details.resetAt), NO_ACTIVE_SUBSCRIPTION
//   403 FORBIDDEN, MODEL_NOT_IN_PLAN, WORKSPACE_SUSPENDED, TRANSFER_NOT_ALLOWED,
//       SECOND_FACTOR_STEP_UP (a user with a second factor and no recent proof of it.
//       Operators: payment approval and refund, grants, adjustments, reversals, usage refund, both
//       reconciliation decisions, all of pricing, creating, changing and activating a plan, and
//       settings other than `alerts`, `seller` and `reservationTtlSeconds`.
//       Workspace admins: subscription checkout and renewal. Resellers: credit transfers)
//   404 NOT_FOUND       413 FILE_TOO_LARGE
//   409 IDEMPOTENCY_KEY_REUSED, PAYMENT_ALREADY_SUBMITTED, BANK_REFERENCE_ALREADY_USED,
//       PAYMENT_NOT_DECIDABLE, PAYMENT_NOT_EDITABLE, PAYMENT_UNDER_REVIEW, PLAN_NOT_AVAILABLE,
//       SUBSCRIPTION_NOT_ACTIVE, SUBSCRIPTION_CANCELLED, RENEWAL_ALREADY_REQUESTED, SEAT_OCCUPIED,
//       USER_ALREADY_SEATED, INSUFFICIENT_TRANSFERABLE_CREDIT (details.transferable), NOT_REFUNDABLE,
//       NOT_REVERSIBLE (details.available), ALREADY_RESOLVED, MODEL_NOT_PRICED,
//       PRICE_BELOW_MINIMUM (details.violations),
//       SUPPLIER_COST_ABOVE_BOUND (details.supplierCostBound; repeat with confirmAboveBound),
//       OVERFLOW_NOT_OPEN (details.split; details.supplierCost = the only total the capacity engine
//       still agrees with, null = its settlement has not arrived yet, so try again later),
//       CAPACITY_IN_RECONCILE (details.reservationIds; a supplier cost is taken only after each of them
//       was resolved at POST /api/admin/supply/capacity/reservations/:id/resolve)
//   429 BUDGET_EXCEEDED (details.scope, resetAt), SPENDING_CAP_REACHED (details.scope 'api_key')
import { z } from 'zod';
import { isoDateTime, pageQuerySchema } from './common.ts';
import { PLAN_TOOLS, RATE_LIMIT_WINDOWS, type PlanTool } from '../billing.ts';
import {
  moneyStringSchema,
  nonNegativeMoneyStringSchema,
  parseNanoUsd,
  positiveUsdAmountInputSchema,
  usdAmountInputSchema,
  wholeAmountStringSchema,
} from '../money.ts';

export const walletDtoSchema = z.object({
  available: nonNegativeMoneyStringSchema,
  reserved: nonNegativeMoneyStringSchema,
  /** Current presentation rate: whole TOMAN per 1 USD. */
  tomanPerUsd: wholeAmountStringSchema,
});
export type WalletDto = z.infer<typeof walletDtoSchema>;

const dailySpendSchema = z.array(
  z.object({
    date: z.string(),
    amount: nonNegativeMoneyStringSchema,
    requests: z.number().int(),
  }),
);

export const ledgerTransactionTypeSchema = z.enum([
  'PAYMENT',
  'GRANT',
  'RESERVE',
  'SETTLE',
  'RELEASE',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'EXPIRY',
  'REFUND',
  'REVERSAL',
  'ADJUSTMENT',
  'SUBSCRIPTION_PAYMENT',
]);
export type LedgerTransactionType = z.infer<typeof ledgerTransactionTypeSchema>;

/** A ledger transaction as seen from one workspace's wallet. */
export const ledgerTransactionDtoSchema = z.object({
  id: z.string(),
  type: ledgerTransactionTypeSchema,
  createdAt: isoDateTime,
  /** Net effect on the workspace's available balance (signed). */
  availableDelta: moneyStringSchema,
  /** Net effect on the workspace's reserved balance (signed). */
  reservedDelta: moneyStringSchema,
  externalReference: z.string().nullable(),
  relatedRequestId: z.string().nullable(),
  /** Original currency snapshot for payments. */
  original: z
    .object({
      amount: wholeAmountStringSchema,
      currency: z.enum(['TOMAN', 'IRR', 'USD']),
      tomanPerUsd: wholeAmountStringSchema,
    })
    .nullable(),
  note: z.string().nullable(),
});
export type LedgerTransactionDto = z.infer<typeof ledgerTransactionDtoSchema>;

/**
 * Why credit is still held for a request that is no longer running. `outcome_unknown`: the answer was
 * cut off or timed out, and the work may have been done. `usage_unknown`: an answer came without a
 * usable token count. `interrupted`: the request never reported an end; it has no usage record, so
 * this reason appears only in CreditHoldsDto.
 */
export const usageHoldReasonSchema = z.enum(['outcome_unknown', 'usage_unknown', 'interrupted']);
export type UsageHoldReason = z.infer<typeof usageHoldReasonSchema>;
export const usageHoldSchema = z.object({
  /** Still reserved: in the wallet or in the seat's allowance, as `funding` says. */
  amount: nonNegativeMoneyStringSchema,
  reason: usageHoldReasonSchema,
  /** When the credit was set aside, at the start of the request. */
  since: isoDateTime,
});
export type UsageHold = z.infer<typeof usageHoldSchema>;
export const usageRecordDtoSchema = z.object({
  id: z.string(),
  createdAt: isoDateTime,
  requestId: z.string(),
  modelId: z.string(),
  funding: z.enum(['wallet', 'subscription']),
  surface: z.string(),
  userId: z.string().nullable(),
  apiKeyId: z.string().nullable(),
  outcome: z.enum(['completed', 'partial', 'failed']),
  inputTokens: z.number().int(),
  cachedInputTokens: z.number().int(),
  outputTokens: z.number().int(),
  reasoningTokens: z.number().int(),
  charged: nonNegativeMoneyStringSchema,
  priceVersionId: z.string(),
  /** Volume discount applied to the prices of that version. */
  discountBps: z.number().int(),
  usageSource: z.enum(['provider', 'estimated', 'unknown']),
  /**
   * Set while credit is held until an operator has reviewed the request; `charged` is not final then.
   * null = nothing is held.
   */
  hold: usageHoldSchema.nullable().default(null),
  /**
   * An operator decided the charge after the request had ended. Explains a `failed` request with a
   * charge. `false` with `failed` and a charge: the request used tokens before it failed.
   */
  reviewed: z.boolean().default(false),
});
export type UsageRecordDto = z.infer<typeof usageRecordDtoSchema>;

/**
 * Holds that await an operator's review. They are only a part of what is reserved:
 * - ADMIN: wallet `reserved` = `walletHeld` + the holds of requests still in flight (running, or
 *   ended without a report and not yet picked up by the worker).
 * - MEMBER: allowance `reserved` also contains requests in flight, and belongs to the current period
 *   of the seat. `allowanceHeld` also counts the person's holds from earlier periods and seats.
 */
export const creditHoldsDtoSchema = z.object({
  /** Sum of all wallet-funded holds the caller may see, also of those beyond the list. */
  walletHeld: nonNegativeMoneyStringSchema,
  /** The same for holds on seat allowances. */
  allowanceHeld: nonNegativeMoneyStringSchema,
  /** Newest first, at most 200. */
  holds: z.array(
    z.object({
      id: z.string(),
      amount: nonNegativeMoneyStringSchema,
      funding: z.enum(['wallet', 'subscription']),
      reason: usageHoldReasonSchema,
      since: isoDateTime,
      requestId: z.string(),
      modelId: z.string(),
      /** The row of the usage list; null when the request has none (`interrupted`). */
      usageRecordId: z.string().nullable(),
    }),
  ),
  /** More holds exist than are listed. */
  truncated: z.boolean(),
});
export type CreditHoldsDto = z.infer<typeof creditHoldsDtoSchema>;

export const paymentStatusSchema = z.enum(['REQUESTED', 'SUBMITTED', 'APPROVED', 'REJECTED']);
export type PaymentStatus = z.infer<typeof paymentStatusSchema>;

export const paymentDtoSchema = z.object({
  id: z.string(),
  /** Human-readable invoice number. */
  invoiceNumber: z.string(),
  purpose: z.enum(['TOPUP', 'SUBSCRIPTION']),
  status: paymentStatusSchema,
  createdAt: isoDateTime,
  submittedAt: isoDateTime.nullable(),
  decidedAt: isoDateTime.nullable(),
  /** Amount before tax, whole TOMAN. This converts to the credit. */
  amountToman: wholeAmountStringSchema,
  /** Tax presentation only (basis points and whole TOMAN). Not part of the credit. */
  taxBps: z.number().int().nonnegative(),
  taxToman: wholeAmountStringSchema,
  totalToman: wholeAmountStringSchema,
  /** Rate snapshot taken when the payment was requested. */
  tomanPerUsd: wholeAmountStringSchema,
  /** Wallet credit that approval adds. SUBSCRIPTION: the plan's API credit grant, usually zero. */
  creditUsd: nonNegativeMoneyStringSchema,
  /** USD value of `amountToman` at the snapshot rate: the credit or the subscription price. */
  valueUsd: nonNegativeMoneyStringSchema,
  bankReference: z.string().nullable(),
  hasProof: z.boolean(),
  rejectionReason: z.string().nullable(),
  /** Set for SUBSCRIPTION purpose. */
  subscriptionId: z.string().nullable(),
});
export type PaymentDto = z.infer<typeof paymentDtoSchema>;

/** Who issues the invoice. null = the operator has not configured it. */
export const sellerDtoSchema = z.object({
  legalName: z.string().nullable(),
  address: z.string().nullable(),
  /** Economic code or national ID as the operator entered it; not checked with any authority. */
  taxId: z.string().nullable(),
});
export type SellerDto = z.infer<typeof sellerDtoSchema>;

/** Where the customer transfers the money. null = the operator has not configured it. */
export const payeeDtoSchema = z.object({
  bankName: z.string().nullable(),
  accountHolder: z.string().nullable(),
  accountNumber: z.string().nullable(),
  /** IBAN (Sheba) without spaces: IR followed by 24 digits. */
  iban: z.string().nullable(),
});
export type PayeeDto = z.infer<typeof payeeDtoSchema>;

/**
 * A payment with the details needed to pay it. The current settings are shown until the bank
 * reference is submitted; from then on the details stay as they were at that moment.
 */
export const paymentDetailsDtoSchema = paymentDtoSchema.extend({
  seller: sellerDtoSchema,
  payee: payeeDtoSchema,
});
export type PaymentDetailsDto = z.infer<typeof paymentDetailsDtoSchema>;

export const adminPaymentDtoSchema = paymentDtoSchema.extend({
  workspaceId: z.string(),
  workspaceName: z.string(),
  requestedByEmail: z.string().nullable(),
  decidedByEmail: z.string().nullable(),
  ledgerTransactionId: z.string().nullable(),
  /** Warning for the operator: another workspace has submitted the same bank reference. */
  referenceUsedElsewhere: z.boolean(),
});
export type AdminPaymentDto = z.infer<typeof adminPaymentDtoSchema>;

/** Upper bound of one top-up request, whole TOMAN. */
export const MAX_TOPUP_TOMAN = 1_000_000_000_000n;

export const createPaymentRequestSchema = z.object({
  purpose: z.literal('TOPUP').default('TOPUP'),
  /** Whole TOMAN before tax. */
  amountToman: wholeAmountStringSchema
    .max(15)
    .refine(
      (v) => /^\d+$/.test(v) && BigInt(v) > 0n && BigInt(v) <= MAX_TOPUP_TOMAN,
      'amount is out of range',
    ),
});
export type CreatePaymentRequest = z.infer<typeof createPaymentRequestSchema>;

export const submitPaymentRequestSchema = z.object({
  bankReference: z.string().trim().min(3).max(64),
});
export type SubmitPaymentRequest = z.infer<typeof submitPaymentRequestSchema>;

export const rejectPaymentRequestSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});
export type RejectPaymentRequest = z.infer<typeof rejectPaymentRequestSchema>;

export const adminPaymentsQuerySchema = z.object({
  status: paymentStatusSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminPaymentsQuery = z.infer<typeof adminPaymentsQuerySchema>;

// ====================================================================== shared request parts
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, 'must be 8 to 64 letters, digits, "-" or "_"');
const reasonSchema = z.string().trim().min(1).max(500);
export const reasonRequestSchema = z.object({ reason: reasonSchema });
export type ReasonRequest = z.infer<typeof reasonRequestSchema>;

// ====================================================================== invoice and lots
export const invoiceDtoSchema = z.object({
  /** Always a pro forma document; MuxAI is not connected to an official tax system. */
  kind: z.literal('PRO_FORMA'),
  payment: paymentDtoSchema,
  seller: sellerDtoSchema,
  payee: payeeDtoSchema,
  customer: z.object({ workspaceId: z.string(), name: z.string() }),
  line: z.object({
    purpose: z.enum(['TOPUP', 'SUBSCRIPTION']),
    /** SUBSCRIPTION only. */
    planName: z.string().nullable(),
    interval: z.enum(['MONTHLY', 'ANNUAL']).nullable(),
    seatCount: z.number().int().nullable(),
  }),
});
export type InvoiceDto = z.infer<typeof invoiceDtoSchema>;

export const creditLotKindSchema = z.enum(['TRIAL', 'PROMO', 'PAID']);
export type CreditLotKindDto = z.infer<typeof creditLotKindSchema>;
export const creditLotDtoSchema = z.object({
  id: z.string(),
  kind: creditLotKindSchema,
  originalAmount: nonNegativeMoneyStringSchema,
  remaining: nonNegativeMoneyStringSchema,
  expiresAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
});
export type CreditLotDto = z.infer<typeof creditLotDtoSchema>;

// ====================================================================== budgets
export const budgetPeriodSchema = z.enum(['NONE', 'MONTHLY']);
export type BudgetPeriodDto = z.infer<typeof budgetPeriodSchema>;
export const budgetDtoSchema = z.object({
  scope: z.enum(['workspace', 'member', 'api_key']),
  /** Workspace, user or API key ID. */
  scopeId: z.string(),
  /** Member or key name; null for the workspace. */
  name: z.string().nullable(),
  limit: nonNegativeMoneyStringSchema,
  consumed: nonNegativeMoneyStringSchema,
  reserved: nonNegativeMoneyStringSchema,
  /** Never negative. */
  remaining: nonNegativeMoneyStringSchema,
  /**
   * Used beyond the limit. Possible when the provider reports more usage than the request had
   * reserved, or when the limit was lowered. New requests are refused until it is zero.
   */
  overLimit: nonNegativeMoneyStringSchema,
  /** MONTHLY resets on the first of the month, 00:00 UTC. NONE counts from when it was set. */
  period: budgetPeriodSchema,
  resetAt: isoDateTime.nullable(),
});
export type BudgetDto = z.infer<typeof budgetDtoSchema>;
export const budgetsDtoSchema = z.object({
  workspace: budgetDtoSchema.nullable(),
  members: z.array(budgetDtoSchema),
  /** Keys that have a spending limit. */
  apiKeys: z.array(budgetDtoSchema),
  /** What members may still spend compared with the wallet. A cap is not money. */
  allocation: z.object({
    available: nonNegativeMoneyStringSchema,
    allocated: nonNegativeMoneyStringSchema,
    unallocated: nonNegativeMoneyStringSchema,
    /** True when the caps together exceed the wallet. */
    overAllocated: z.boolean(),
  }),
});
export type BudgetsDto = z.infer<typeof budgetsDtoSchema>;
export const setBudgetRequestSchema = z.object({
  /** Zero blocks all spending. */
  limit: usdAmountInputSchema,
  period: budgetPeriodSchema,
});
export type SetBudgetRequest = z.infer<typeof setBudgetRequestSchema>;

// ====================================================================== plans and subscriptions
export const billingIntervalSchema = z.enum(['MONTHLY', 'ANNUAL']);
export type BillingIntervalDto = z.infer<typeof billingIntervalSchema>;
export const planRateLimitSchema = z.object({
  window: z.enum(RATE_LIMIT_WINDOWS),
  maxRequests: z.number().int().positive().nullable(),
  maxTokens: z.number().int().positive().nullable(),
});
/** MANUAL: the customer requests each renewal. INVOICE: a renewal invoice is issued 7 days before the end. */
export const renewalRuleSchema = z.enum(['MANUAL', 'INVOICE']);

/** The Studio features among stored values. Names from before the fixed vocabulary are dropped. */
export const planToolsOf = (stored: readonly string[]): PlanTool[] =>
  PLAN_TOOLS.filter((tool) => stored.includes(tool));
/** Tolerant on output: an unknown value is dropped, never an error. */
const planToolsSchema = z.array(z.string()).transform(planToolsOf);

const planFields = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500),
  /** `null` = not sold for this interval. */
  monthlyPrice: nonNegativeMoneyStringSchema.nullable(),
  annualPrice: nonNegativeMoneyStringSchema.nullable(),
  seatCount: z.number().int().min(1).max(1000),
  /** Included usage per seat and monthly usage period, at the workspace's customer prices. */
  allowancePerSeat: nonNegativeMoneyStringSchema,
  /** `null` = every model. */
  allowedModels: z.array(z.string().min(1).max(200)).min(1).max(200).nullable(),
  rateLimits: z.array(planRateLimitSchema).max(6),
  /** Studio features beyond chat, playground and comparison, which belong to every plan. */
  tools: planToolsSchema,
  renewalRule: renewalRuleSchema,
  /** Explicit API credit added to the wallet per paid term, expiring with the term. Zero = none. */
  apiCreditGrant: nonNegativeMoneyStringSchema,
};
export const planInputSchema = z
  .object({
    ...planFields,
    monthlyPrice: positiveUsdAmountInputSchema.nullable(),
    annualPrice: positiveUsdAmountInputSchema.nullable(),
    allowancePerSeat: positiveUsdAmountInputSchema,
    apiCreditGrant: usdAmountInputSchema,
    tools: z
      .array(z.enum(PLAN_TOOLS))
      .max(PLAN_TOOLS.length)
      .refine((tools) => new Set(tools).size === tools.length, 'each tool once'),
  })
  .refine((p) => p.monthlyPrice !== null || p.annualPrice !== null, {
    message: 'a plan needs a monthly or an annual price',
    path: ['monthlyPrice'],
  })
  .refine((p) => new Set(p.rateLimits.map((r) => r.window)).size === p.rateLimits.length, {
    message: 'one rate limit per window',
    path: ['rateLimits'],
  });
export type PlanInput = z.infer<typeof planInputSchema>;
export const planDtoSchema = z.object({
  id: z.string(),
  versionId: z.string(),
  ...planFields,
});
export type PlanDto = z.infer<typeof planDtoSchema>;
export const adminPlanDtoSchema = planDtoSchema.extend({
  version: z.number().int(),
  /** Archived plans cannot be bought or renewed. */
  active: z.boolean(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});
export type AdminPlanDto = z.infer<typeof adminPlanDtoSchema>;
export const planStatusRequestSchema = z.object({ active: z.boolean() });
export type PlanStatusRequest = z.infer<typeof planStatusRequestSchema>;

export const subscriptionStatusSchema = z.enum([
  'PENDING_PAYMENT',
  'ACTIVE',
  'EXPIRED',
  'CANCELLED',
]);
export type SubscriptionStatusDto = z.infer<typeof subscriptionStatusSchema>;
export const seatDtoSchema = z.object({
  id: z.string(),
  position: z.number().int(),
  user: z.object({ id: z.string(), name: z.string(), email: z.string() }).nullable(),
  assignedAt: isoDateTime.nullable(),
  /** Allowance of the current usage period; null while the subscription is not active. */
  usage: z
    .object({
      limit: nonNegativeMoneyStringSchema,
      consumed: nonNegativeMoneyStringSchema,
      reserved: nonNegativeMoneyStringSchema,
      remaining: nonNegativeMoneyStringSchema,
      resetAt: isoDateTime,
    })
    .nullable(),
});
export type SeatDto = z.infer<typeof seatDtoSchema>;
export const subscriptionDtoSchema = z.object({
  id: z.string(),
  status: subscriptionStatusSchema,
  /** The plan version this subscription bought. */
  plan: planDtoSchema,
  interval: billingIntervalSchema,
  createdAt: isoDateTime,
  startsAt: isoDateTime.nullable(),
  endsAt: isoDateTime.nullable(),
  /** ACTIVE but will not renew. */
  cancelAtPeriodEnd: z.boolean(),
  cancelledAt: isoDateTime.nullable(),
  /** Open first or renewal payment. */
  openPaymentId: z.string().nullable(),
  /** Empty until the first payment is approved. */
  seats: z.array(seatDtoSchema),
});
export type SubscriptionDto = z.infer<typeof subscriptionDtoSchema>;
export const adminSubscriptionDtoSchema = subscriptionDtoSchema.extend({
  workspaceId: z.string(),
  workspaceName: z.string(),
});
export type AdminSubscriptionDto = z.infer<typeof adminSubscriptionDtoSchema>;
export const subscriptionCheckoutDtoSchema = z.object({
  subscription: subscriptionDtoSchema,
  payment: paymentDetailsDtoSchema,
});
export type SubscriptionCheckoutDto = z.infer<typeof subscriptionCheckoutDtoSchema>;
export const createSubscriptionRequestSchema = z.object({
  planId: z.string().min(1),
  interval: billingIntervalSchema,
});
export type CreateSubscriptionRequest = z.infer<typeof createSubscriptionRequestSchema>;
export const renewSubscriptionRequestSchema = z.object({
  /** Default: the current interval. */
  interval: billingIntervalSchema.optional(),
});
export type RenewSubscriptionRequest = z.infer<typeof renewSubscriptionRequestSchema>;
export const assignSeatRequestSchema = z.object({ userId: z.string().min(1) });
export type AssignSeatRequest = z.infer<typeof assignSeatRequestSchema>;
export const adminSubscriptionsQuerySchema = pageQuerySchema.extend({
  workspaceId: z.string().min(1).optional(),
  status: subscriptionStatusSchema.optional(),
});
export type AdminSubscriptionsQuery = z.infer<typeof adminSubscriptionsQuerySchema>;

export const subscriptionAllowanceDtoSchema = z.object({
  subscriptionId: z.string(),
  seatId: z.string(),
  planName: z.string(),
  limit: nonNegativeMoneyStringSchema,
  consumed: nonNegativeMoneyStringSchema,
  reserved: nonNegativeMoneyStringSchema,
  remaining: nonNegativeMoneyStringSchema,
  resetAt: isoDateTime,
  expiresAt: isoDateTime,
  allowedModels: z.array(z.string()).nullable(),
  rateLimits: z.array(planRateLimitSchema),
  tools: planToolsSchema,
});
export type SubscriptionAllowanceDto = z.infer<typeof subscriptionAllowanceDtoSchema>;

// ====================================================================== overview
export const billingOverviewDtoSchema = z.object({
  /** Admins only; null for a MEMBER. */
  wallet: walletDtoSchema.nullable(),
  /** Metered charges in the last 30 days: of the workspace, or the MEMBER's own. */
  spend30d: nonNegativeMoneyStringSchema,
  requests30d: z.number().int().nonnegative(),
  /** One point per UTC day, oldest first. */
  dailySpend: dailySpendSchema,
  /** The caller's own budget; null = none set. */
  budget: budgetDtoSchema.nullable(),
  /** The caller's own seat; null = no active seat. */
  allowance: subscriptionAllowanceDtoSchema.nullable(),
});
export type BillingOverviewDto = z.infer<typeof billingOverviewDtoSchema>;

// ====================================================================== customer reports
const reportRange = {
  /** Inclusive; default: 30 days before `to`. */
  from: isoDateTime.optional(),
  /** Exclusive; default: now. */
  to: isoDateTime.optional(),
};
const rangeOrdered = (q: { from?: string | undefined; to?: string | undefined }) =>
  !q.from || !q.to || q.from < q.to;
const rangeMessage = { message: 'from must precede to', path: ['from'] };

export const reportRangeQuerySchema = z.object(reportRange).refine(rangeOrdered, rangeMessage);
export type ReportRangeQuery = z.infer<typeof reportRangeQuerySchema>;
export const usageReportGroupSchema = z.enum(['day', 'member', 'api_key', 'model']);
export type UsageReportGroup = z.infer<typeof usageReportGroupSchema>;
export const usageReportQuerySchema = z
  .object({ groupBy: usageReportGroupSchema, ...reportRange })
  .refine(rangeOrdered, rangeMessage);
export type UsageReportQuery = z.infer<typeof usageReportQuerySchema>;

const usageTokens = {
  /** Without cached tokens. */
  inputTokens: z.number().int(),
  cachedInputTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
  outputTokens: z.number().int(),
};
const usageFigures = {
  requests: z.number().int(),
  ...usageTokens,
  /** Charged to the wallet, before refunds. */
  walletCharged: nonNegativeMoneyStringSchema,
  /** Given back since then for this usage. */
  refunded: nonNegativeMoneyStringSchema,
  /** Used from subscription allowances. Already paid with the plan: never add it to spend. */
  allowanceUsed: nonNegativeMoneyStringSchema,
};
export const usageReportRowSchema = z.object({
  /** UTC date, user ID, API key ID or model ID; '' = usage without a user or without a key. */
  key: z.string(),
  /** Name of the member or key; otherwise the key. */
  label: z.string(),
  ...usageFigures,
});
export type UsageReportRow = z.infer<typeof usageReportRowSchema>;
/** A MEMBER gets rows and totals of their own usage. */
export const usageReportDtoSchema = z.object({
  from: isoDateTime,
  to: isoDateTime,
  groupBy: usageReportGroupSchema,
  totals: z.object(usageFigures),
  rows: z.array(usageReportRowSchema),
});
export type UsageReportDto = z.infer<typeof usageReportDtoSchema>;

/** Allowance used by one person on one seat in one usage period. */
export const subscriptionUsageRowSchema = z.object({
  subscriptionId: z.string(),
  planName: z.string(),
  seatId: z.string(),
  seatPosition: z.number().int(),
  periodStart: isoDateTime,
  periodEnd: isoDateTime,
  /** Allowance of the seat for that whole period. */
  limit: nonNegativeMoneyStringSchema,
  userId: z.string().nullable(),
  userName: z.string().nullable(),
  requests: z.number().int(),
  ...usageTokens,
  /** Within the requested range. */
  used: nonNegativeMoneyStringSchema,
});
export type SubscriptionUsageRow = z.infer<typeof subscriptionUsageRowSchema>;
export const subscriptionUsageReportDtoSchema = z.object({
  from: isoDateTime,
  to: isoDateTime,
  totalUsed: nonNegativeMoneyStringSchema,
  rows: z.array(subscriptionUsageRowSchema),
});
export type SubscriptionUsageReportDto = z.infer<typeof subscriptionUsageReportDtoSchema>;

export const creditAllocationsDtoSchema = z.object({
  from: isoDateTime,
  to: isoDateTime,
  /** opening + every movement = closing, holds included. Admins only; null for a MEMBER. */
  wallet: z
    .object({
      opening: nonNegativeMoneyStringSchema,
      closing: nonNegativeMoneyStringSchema,
      movements: z.array(
        z.object({
          type: ledgerTransactionTypeSchema,
          /** Signed change of the wallet. */
          amount: moneyStringSchema,
          transactions: z.number().int(),
        }),
      ),
    })
    .nullable(),
  /** Allocations to members as they are now; a MEMBER sees only their own. */
  members: z.array(budgetDtoSchema),
});
export type CreditAllocationsDto = z.infer<typeof creditAllocationsDtoSchema>;

/** Lists by creation time. */
export const datedPageQuerySchema = pageQuerySchema
  .extend({ from: isoDateTime.optional(), to: isoDateTime.optional() })
  .refine(rangeOrdered, rangeMessage);
export type DatedPageQuery = z.infer<typeof datedPageQuerySchema>;

// ====================================================================== reseller
export const resellerCreditDtoSchema = z.object({
  available: nonNegativeMoneyStringSchema,
  reserved: nonNegativeMoneyStringSchema,
  /** Paid credit that may be transferred. Trial and promotional credit may not. */
  distributable: nonNegativeMoneyStringSchema,
  /** Transfers minus operator reversals. */
  allocatedTotal: nonNegativeMoneyStringSchema,
  customers: z.array(
    z.object({
      workspaceId: z.string(),
      name: z.string(),
      status: z.enum(['ACTIVE', 'SUSPENDED']),
      available: nonNegativeMoneyStringSchema,
      reserved: nonNegativeMoneyStringSchema,
      allocatedTotal: nonNegativeMoneyStringSchema,
      spend30d: nonNegativeMoneyStringSchema,
      requests30d: z.number().int(),
    }),
  ),
});
export type ResellerCreditDto = z.infer<typeof resellerCreditDtoSchema>;
/** Wallet-funded usage of the last 30 UTC days. No users, keys, requests or content. */
export const resellerCustomerUsageDtoSchema = z.object({
  workspaceId: z.string(),
  name: z.string(),
  spend30d: nonNegativeMoneyStringSchema,
  requests30d: z.number().int(),
  dailySpend: dailySpendSchema,
  byModel: z.array(
    z.object({
      modelId: z.string(),
      amount: nonNegativeMoneyStringSchema,
      requests: z.number().int(),
    }),
  ),
});
export type ResellerCustomerUsageDto = z.infer<typeof resellerCustomerUsageDtoSchema>;
export const createTransferRequestSchema = z.object({
  customerWorkspaceId: z.string().min(1),
  amount: positiveUsdAmountInputSchema,
  note: z.string().trim().max(200).optional(),
  idempotencyKey: idempotencyKeySchema,
});
export type CreateTransferRequest = z.infer<typeof createTransferRequestSchema>;
export const transferDtoSchema = z.object({
  id: z.string(),
  /** REVERSAL: an operator returned credit to the reseller. */
  type: z.enum(['TRANSFER', 'REVERSAL']),
  customerWorkspaceId: z.string(),
  customerName: z.string(),
  amount: nonNegativeMoneyStringSchema,
  note: z.string().nullable(),
  createdAt: isoDateTime,
});
export type TransferDto = z.infer<typeof transferDtoSchema>;

// ====================================================================== operator pricing and settings
export const priceScopeSchema = z.enum(['PUBLIC', 'RESELLER', 'WORKSPACE']);
export type PriceScopeDto = z.infer<typeof priceScopeSchema>;
/** USD per 1,000,000 tokens, per image, per second and per request. Omitted optional = not sold. */
export const priceListDtoSchema = z.object({
  input: nonNegativeMoneyStringSchema,
  cachedInput: nonNegativeMoneyStringSchema,
  cacheWrite: nonNegativeMoneyStringSchema,
  output: nonNegativeMoneyStringSchema,
  perImage: nonNegativeMoneyStringSchema.optional(),
  perAudioSecond: nonNegativeMoneyStringSchema.optional(),
  perVideoSecond: nonNegativeMoneyStringSchema.optional(),
  perRequest: nonNegativeMoneyStringSchema.optional(),
});
export type PriceListDto = z.infer<typeof priceListDtoSchema>;
export const priceListInputSchema = z.object({
  input: usdAmountInputSchema,
  cachedInput: usdAmountInputSchema,
  cacheWrite: usdAmountInputSchema,
  output: usdAmountInputSchema,
  perImage: usdAmountInputSchema.optional(),
  perAudioSecond: usdAmountInputSchema.optional(),
  perVideoSecond: usdAmountInputSchema.optional(),
  perRequest: usdAmountInputSchema.optional(),
});
const marginBpsSchema = z.number().int().min(0).max(9999);
export const adminPriceDtoSchema = z.object({
  priceVersionId: z.string(),
  modelId: z.string(),
  scope: priceScopeSchema,
  workspaceId: z.string().nullable(),
  prices: priceListDtoSchema,
  /** Override stored with this version; null = inherited. */
  targetMarginBps: marginBpsSchema.nullable(),
  /** Target in force: this version, else the public price of the model, else the global default. */
  effectiveMarginBps: marginBpsSchema,
  withdrawn: z.boolean(),
  effectiveAt: isoDateTime,
  createdAt: isoDateTime,
  createdByUserId: z.string().nullable(),
  note: z.string().nullable(),
});
export type AdminPriceDto = z.infer<typeof adminPriceDtoSchema>;

const priceTarget = {
  modelId: z.string().trim().min(1).max(200),
  scope: priceScopeSchema.default('PUBLIC'),
  /** Required for RESELLER (the reseller's workspace) and WORKSPACE, absent for PUBLIC. */
  workspaceId: z.string().min(1).nullable().optional(),
  note: z.string().trim().max(300).optional(),
};
const scopeMatches = (v: { scope: string; workspaceId?: string | null | undefined }) =>
  (v.scope === 'PUBLIC') === !v.workspaceId;
const scopeMessage = {
  message: 'workspaceId is required exactly when scope is not PUBLIC',
  path: ['workspaceId'],
};
const minimumPriceOverride = {
  /**
   * Accept a price below the minimum for the target margin. Needs a note; audited. Requests are
   * still routed only to suppliers that meet the margin, so the model may become unavailable.
   */
  overrideMinimumPrice: z.boolean().optional(),
};
const overrideHasNote = (v: {
  overrideMinimumPrice?: boolean | undefined;
  note?: string | undefined;
}) => !v.overrideMinimumPrice || !!v.note;
const overrideMessage = { message: 'an override needs a note', path: ['note'] };

export const publishPriceRequestSchema = z
  .object({
    ...priceTarget,
    prices: priceListInputSchema,
    targetMarginBps: marginBpsSchema.nullable().optional(),
    /** Default: immediately. */
    effectiveAt: isoDateTime.optional(),
    ...minimumPriceOverride,
  })
  .refine(scopeMatches, scopeMessage)
  .refine(overrideHasNote, overrideMessage);
export type PublishPriceRequest = z.infer<typeof publishPriceRequestSchema>;
export const withdrawPriceRequestSchema = z.object(priceTarget).refine(scopeMatches, scopeMessage);
export type WithdrawPriceRequest = z.infer<typeof withdrawPriceRequestSchema>;
export const setModelMarginRequestSchema = z
  .object({
    /** `null` = use the global default. Publishes a new public version with unchanged prices. */
    targetMarginBps: marginBpsSchema.nullable(),
    note: z.string().trim().max(300).optional(),
    ...minimumPriceOverride,
  })
  .refine(overrideHasNote, overrideMessage);
export type SetModelMarginRequest = z.infer<typeof setModelMarginRequestSchema>;
/** Discount on wallet-funded usage by what the workspace has spent in the current UTC month. */
export const volumeDiscountTierSchema = z.object({
  minMonthlySpend: nonNegativeMoneyStringSchema,
  discountBps: z.number().int().min(1).max(9_999),
});
const volumeTiersSchema = z
  .array(volumeDiscountTierSchema.extend({ minMonthlySpend: usdAmountInputSchema }))
  .max(20)
  .refine(
    (tiers) =>
      tiers.every((tier, i) => {
        const previous = tiers[i - 1];
        return (
          !previous ||
          (parseNanoUsd(tier.minMonthlySpend) > parseNanoUsd(previous.minMonthlySpend) &&
            tier.discountBps > previous.discountBps)
        );
      }),
    'spend and discount must increase from tier to tier',
  );
export const volumeDiscountDtoSchema = z.object({
  /** null = never configured. */
  id: z.string().nullable(),
  /** null = the schedule for every workspace without its own. */
  workspaceId: z.string().nullable(),
  tiers: z.array(volumeDiscountTierSchema),
  note: z.string().nullable(),
  createdAt: isoDateTime.nullable(),
});
export type VolumeDiscountDto = z.infer<typeof volumeDiscountDtoSchema>;
export const publishVolumeDiscountRequestSchema = z
  .object({
    workspaceId: z.string().min(1).nullable(),
    /** Ascending. Empty = no discount. */
    tiers: volumeTiersSchema,
    note: z.string().trim().max(300).optional(),
    ...minimumPriceOverride,
  })
  .refine(overrideHasNote, overrideMessage);
export type PublishVolumeDiscountRequest = z.infer<typeof publishVolumeDiscountRequestSchema>;
export const volumeDiscountQuerySchema = z.object({ workspaceId: z.string().min(1).optional() });
export type VolumeDiscountQuery = z.infer<typeof volumeDiscountQuerySchema>;
/** What a workspace admin sees. */
export const workspaceVolumeDiscountDtoSchema = z.object({
  tiers: z.array(volumeDiscountTierSchema),
  /** Wallet-funded usage of the current UTC month, net of refunds. */
  monthlySpend: nonNegativeMoneyStringSchema,
  currentDiscountBps: z.number().int(),
  resetAt: isoDateTime,
});
export type WorkspaceVolumeDiscountDto = z.infer<typeof workspaceVolumeDiscountDtoSchema>;

export const currentPricesQuerySchema = z
  .object({ scope: priceScopeSchema.default('PUBLIC'), workspaceId: z.string().min(1).optional() })
  .refine(scopeMatches, scopeMessage);
export type CurrentPricesQuery = z.infer<typeof currentPricesQuerySchema>;
export const priceHistoryQuerySchema = pageQuerySchema.extend({
  modelId: z.string().min(1).optional(),
  scope: priceScopeSchema.optional(),
  workspaceId: z.string().min(1).optional(),
});
export type PriceHistoryQuery = z.infer<typeof priceHistoryQuerySchema>;

export const billingSettingsDtoSchema = z.object({
  tomanPerUsd: wholeAmountStringSchema,
  taxBps: z.number().int().min(0).max(10_000),
  defaultTargetMarginBps: marginBpsSchema,
  reservationTtlSeconds: z.number().int().min(30).max(86_400),
  seller: sellerDtoSchema,
  payee: payeeDtoSchema,
  /**
   * Validity of `tomanPerUsd`. Never set or confirmed: `setAt` and `expiresAt` are null and the rate
   * is stale. A stale rate stays in use; warn the operator. The API always sends this and `alerts`.
   */
  exchangeRate: z
    .object({
      setAt: isoDateTime.nullable(),
      validHours: z.number().int(),
      /** Operators are told this long before the rate expires. */
      noticeHours: z.number().int(),
      expiresAt: isoDateTime.nullable(),
      expiresSoon: z.boolean(),
      stale: z.boolean(),
    })
    .optional(),
  /** When alerts are sent. The low-balance threshold of a provider is on the provider. */
  alerts: z
    .object({
      /** Percent of the funded credit that is used, ascending. */
      walletUsedPercents: z.array(z.number().int()),
      budgetUsedPercents: z.array(z.number().int()),
      /** Warn about a supply source whose margin is less than this above the target. 0 = off. */
      marginWarningBps: z.number().int(),
    })
    .optional(),
  updatedAt: isoDateTime,
});
export type BillingSettingsDto = z.infer<typeof billingSettingsDtoSchema>;
/** Latin digits, no separators: what people paste from bank apps in either script. */
const compactBankId = (value: string) =>
  value
    .normalize('NFKC')
    .replace(/[\u06F0-\u06F9]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x06f0 + 0x30))
    .replace(/[\u0660-\u0669]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x0660 + 0x30))
    .replace(/[\s\-\u200B-\u200F]/g, '')
    .toUpperCase();

/** ISO 13616 check digits; Iranian IBANs have exactly 24 digits after IR. */
export function isValidIban(iban: string): boolean {
  const format = iban.startsWith('IR') ? /^IR\d{24}$/ : /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
  if (!format.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) =>
    (c.charCodeAt(0) - 55).toString(),
  );
  return BigInt(digits) % 97n === 1n;
}

const alertPercentsSchema = z.array(z.number().int().min(1).max(100)).min(1).max(10);
const settingText = (max: number) => z.string().trim().min(1).max(max).nullable();

/** Omitted fields stay as they are; null clears a field. */
export const updateBillingSettingsRequestSchema = z
  .object({
    tomanPerUsd: z.string().regex(/^[1-9]\d{0,11}$/, 'must be a positive whole number'),
    taxBps: z.number().int().min(0).max(10_000),
    defaultTargetMarginBps: marginBpsSchema,
    reservationTtlSeconds: z.number().int().min(30).max(86_400),
    /** Renews the validity of an unchanged rate. A changed `tomanPerUsd` does it by itself. */
    confirmExchangeRate: z.literal(true),
    /** `noticeHours` must be below `validHours`. */
    exchangeRate: z
      .object({
        validHours: z.number().int().min(1).max(8_760),
        noticeHours: z.number().int().min(0).max(8_759),
      })
      .partial(),
    alerts: z
      .object({
        walletUsedPercents: alertPercentsSchema,
        budgetUsedPercents: alertPercentsSchema,
        marginWarningBps: marginBpsSchema,
      })
      .partial(),
    seller: z
      .object({ legalName: settingText(200), address: settingText(500), taxId: settingText(50) })
      .partial(),
    payee: z
      .object({
        bankName: settingText(100),
        accountHolder: settingText(200),
        accountNumber: z
          .string()
          .transform(compactBankId)
          .pipe(z.string().regex(/^[0-9A-Z./]{3,40}$/, 'is not an account number'))
          .nullable(),
        iban: z
          .string()
          .transform(compactBankId)
          .refine(isValidIban, 'is not a valid IBAN')
          .nullable(),
      })
      .partial(),
  })
  .partial();
export type UpdateBillingSettingsRequest = z.infer<typeof updateBillingSettingsRequestSchema>;

// ====================================================================== operator credit and corrections
export const adminWalletDtoSchema = z.object({
  workspaceId: z.string(),
  workspaceName: z.string(),
  available: nonNegativeMoneyStringSchema,
  reserved: nonNegativeMoneyStringSchema,
  lots: z.array(creditLotDtoSchema),
});
export type AdminWalletDto = z.infer<typeof adminWalletDtoSchema>;
export const adminTransactionDtoSchema = z.object({
  id: z.string(),
  type: z.string(),
  workspaceId: z.string().nullable(),
  counterpartyWorkspaceId: z.string().nullable(),
  createdAt: isoDateTime,
  legs: z.array(
    z.object({ from: z.string(), to: z.string(), amount: nonNegativeMoneyStringSchema }),
  ),
  externalReference: z.string().nullable(),
  relatedRequestId: z.string().nullable(),
  /** Original of a refund, reversal or correction. */
  relatedTransactionId: z.string().nullable(),
  actorUserId: z.string().nullable(),
  note: z.string().nullable(),
});
export type AdminTransactionDto = z.infer<typeof adminTransactionDtoSchema>;
export const adminTransactionsQuerySchema = pageQuerySchema.extend({
  workspaceId: z.string().min(1).optional(),
});
export type AdminTransactionsQuery = z.infer<typeof adminTransactionsQuerySchema>;

export const createGrantRequestSchema = z.object({
  workspaceId: z.string().min(1),
  kind: z.enum(['TRIAL', 'PROMO']),
  amount: positiveUsdAmountInputSchema,
  /** null = never expires. Must be in the future. */
  expiresAt: isoDateTime.nullable(),
  note: z.string().trim().max(200).optional(),
  idempotencyKey: idempotencyKeySchema,
});
export type CreateGrantRequest = z.infer<typeof createGrantRequestSchema>;
export const createAdjustmentRequestSchema = z.object({
  workspaceId: z.string().min(1),
  direction: z.enum(['CREDIT', 'DEBIT']),
  amount: positiveUsdAmountInputSchema,
  /** Kind of a CREDIT. Only PAID credit can be transferred by a reseller. */
  lotKind: z.enum(['PAID', 'PROMO']).default('PROMO'),
  reason: reasonSchema,
  relatedTransactionId: z.string().min(1).optional(),
  idempotencyKey: idempotencyKeySchema,
});
export type CreateAdjustmentRequest = z.infer<typeof createAdjustmentRequestSchema>;
export const createReversalRequestSchema = z.object({
  transactionId: z.string().min(1),
  /** Default: everything still unspent. */
  amount: positiveUsdAmountInputSchema.optional(),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
});
export type CreateReversalRequest = z.infer<typeof createReversalRequestSchema>;
export const refundRequestSchema = z.object({
  amount: positiveUsdAmountInputSchema,
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
});
export type RefundRequest = z.infer<typeof refundRequestSchema>;

export const financialSummaryQuerySchema = z.object({
  /** Inclusive; default: the beginning. */
  from: isoDateTime.optional(),
  /** Exclusive; default: now. */
  to: isoDateTime.optional(),
  workspaceId: z.string().min(1).optional(),
});
export type FinancialSummaryQuery = z.infer<typeof financialSummaryQuerySchema>;
/**
 * What `grossProfit` and `grossMarginBps` have deducted. BEFORE_FIXED_CAPACITY_COST: some requests
 * were served from capacity bought for a fixed price. Only their per-use fees are deducted, so the
 * profit is a contribution before that price; show it under that name. The price itself is an
 * expense of the supply account (/api/admin/supply/accounts/:id/economics).
 */
export const grossProfitBasisSchema = z.enum(['FULL', 'BEFORE_FIXED_CAPACITY_COST']);
export type GrossProfitBasis = z.infer<typeof grossProfitBasisSchema>;
const profitBasisFields = {
  /** Always sent since Phase 2. */
  grossProfitBasis: grossProfitBasisSchema.optional(),
  /** Usage records with an attempt on fixed-price capacity. */
  fixedCapacityRecords: z.number().int().optional(),
};

export const financialSummaryDtoSchema = z.object({
  /** External top-ups only. Reseller transfers and grants are not deposits. */
  deposits: nonNegativeMoneyStringSchema,
  depositRefunds: nonNegativeMoneyStringSchema,
  subscriptionPayments: nonNegativeMoneyStringSchema,
  subscriptionRefunds: nonNegativeMoneyStringSchema,
  creditGranted: nonNegativeMoneyStringSchema,
  creditExpired: nonNegativeMoneyStringSchema,
  /** Internal movement, shown for control. Not a sale. */
  resellerTransfers: nonNegativeMoneyStringSchema,
  /** Collected from wallets for metered usage = paidUsage + promoUsage. Excludes write-offs. */
  meteredUsage: nonNegativeMoneyStringSchema,
  paidUsage: nonNegativeMoneyStringSchema,
  promoUsage: nonNegativeMoneyStringSchema,
  /** Usage nobody paid for. Never part of revenue. */
  writtenOff: nonNegativeMoneyStringSchema,
  usageRefunds: nonNegativeMoneyStringSchema,
  /** Straight-line recognition. Negative in a range that only contains a refund. */
  subscriptionRevenue: moneyStringSchema,
  /** paidUsage + subscriptionRevenue - usage refunds of paid credit. */
  netServiceRevenue: moneyStringSchema,
  /** Known supplier cost, including subscription usage. */
  supplierCost: nonNegativeMoneyStringSchema,
  /** Usage records whose supplier cost is still unknown. */
  pendingCostRecords: z.number().int(),
  grossProfit: moneyStringSchema,
  /** null without revenue. */
  grossMarginBps: z.number().int().nullable(),
  ...profitBasisFields,
  /** Credit in customer wallets, as of now or `to`. */
  walletLiability: nonNegativeMoneyStringSchema,
  /** Subscription payments not yet recognized as revenue, as of now or `to`. */
  deferredRevenue: nonNegativeMoneyStringSchema,
  /** walletLiability + deferredRevenue. */
  creditLiability: nonNegativeMoneyStringSchema,
});
export type FinancialSummaryDto = z.infer<typeof financialSummaryDtoSchema>;

export const reportGroupSchema = z.enum(['day', 'model', 'provider', 'route', 'workspace']);
export type ReportGroup = z.infer<typeof reportGroupSchema>;
export const financialReportQuerySchema = z
  .object({
    groupBy: reportGroupSchema,
    /** Inclusive; default: 30 days before `to`. */
    from: isoDateTime.optional(),
    /** Exclusive; default: now. */
    to: isoDateTime.optional(),
    workspaceId: z.string().min(1).optional(),
  })
  .refine((q) => !q.from || !q.to || q.from < q.to, {
    message: 'from must precede to',
    path: ['from'],
  });
export type FinancialReportQuery = z.infer<typeof financialReportQuerySchema>;
export const financialReportRowSchema = z.object({
  /**
   * UTC date, model ID, provider ID, route ID or workspace ID. Provider or route '' = none was tried.
   * Revenue belongs to the one that served the request, cost to each one that caused it.
   */
  key: z.string(),
  /** Workspace name; otherwise the key. */
  label: z.string(),
  requests: z.number().int(),
  ...usageTokens,
  /** Paid usage minus refunds of it. */
  usageRevenue: moneyStringSchema,
  /** Recognized straight-line. Always zero when grouped by model, provider or route. */
  subscriptionRevenue: moneyStringSchema,
  promoUsage: nonNegativeMoneyStringSchema,
  writtenOff: nonNegativeMoneyStringSchema,
  /** Known cost, including subscription usage. A lower bound while `pendingCostRecords` is not 0. */
  supplierCost: nonNegativeMoneyStringSchema,
  /**
   * Usage records whose supplier cost is unknown; show it next to the profit. By provider or route,
   * a record counts on each one with an attempt of unknown cost, so rows may exceed the total.
   */
  pendingCostRecords: z.number().int(),
  /** An upper bound while `pendingCostRecords` is not 0. */
  grossProfit: moneyStringSchema,
  /** null without revenue, and while `pendingCostRecords` is not 0. */
  grossMarginBps: z.number().int().nullable(),
  /** By provider or route: records with such an attempt on that provider or route. */
  ...profitBasisFields,
  /** Credit owed at `to`. Only when grouped by workspace, otherwise null. */
  walletLiability: nonNegativeMoneyStringSchema.nullable(),
  /** Subscription service still owed at `to`. Only when grouped by workspace, otherwise null. */
  deferredRevenue: nonNegativeMoneyStringSchema.nullable(),
});
export type FinancialReportRow = z.infer<typeof financialReportRowSchema>;
export const financialReportDtoSchema = z.object({
  from: isoDateTime,
  to: isoDateTime,
  groupBy: reportGroupSchema,
  /** Rows add up to these totals, with `unallocatedSubscriptionRevenue`. */
  totals: financialSummaryDtoSchema,
  /** Volume in the range. A workspace is active when it made a request that was settled. */
  volume: z.object({
    requests: z.number().int(),
    ...usageTokens,
    activeWorkspaces: z.number().int(),
  }),
  rows: z.array(financialReportRowSchema),
  /** Subscription revenue that belongs to no single model, provider or route. Zero by day and workspace. */
  unallocatedSubscriptionRevenue: moneyStringSchema,
  /**
   * Fixed-price supply in the range. The profits above are contributions before this cost; here it is
   * taken off once, for the whole range. `null` for one workspace, which carries no fixed cost, and
   * without the supply domain.
   */
  supply: z
    .object({
      /** Label of the request-level profits above. */
      requestProfitBasis: z.literal('CONTRIBUTION_BEFORE_FIXED_CAPACITY_COST'),
      /** Fixed cost recognized in the range. */
      fixedCapacityCost: moneyStringSchema,
      /** Usage fees invoiced apart from the requests, recognized in the range. */
      invoicedUsageFees: moneyStringSchema,
      /** `totals.grossProfit` less the two. */
      grossProfitAfterFixedCapacity: moneyStringSchema,
      /** Rounded down like every margin here; `null` without revenue or while a cost is pending. */
      grossMarginAfterFixedCapacityBps: z.number().int().nullable(),
      accounts: z.array(
        z.object({
          /** `null` = cost recorded for an agreement. */
          accountId: z.string().nullable(),
          accountName: z.string().nullable(),
          fixedCapacityCost: moneyStringSchema,
          invoicedUsageFees: moneyStringSchema,
        }),
      ),
    })
    .nullable()
    .optional(),
});
export type FinancialReportDto = z.infer<typeof financialReportDtoSchema>;

// ====================================================================== CSV exports
export const exportKindSchema = z.enum(['transactions', 'usage', 'payments']);
export type ExportKind = z.infer<typeof exportKindSchema>;
export const exportQuerySchema = z.object({
  from: isoDateTime.optional(),
  /** Exclusive; default: now. */
  to: isoDateTime.optional(),
});
export type ExportQuery = z.infer<typeof exportQuerySchema>;
export const adminExportQuerySchema = exportQuerySchema.extend({
  /** Default: every workspace. */
  workspaceId: z.string().min(1).optional(),
});
export type AdminExportQuery = z.infer<typeof adminExportQuerySchema>;

// ====================================================================== deleted workspaces
/** Credit left in the wallet of a deleted workspace. Returned with a refund or adjustment. */
export const closedWalletDtoSchema = z.object({
  workspaceId: z.string(),
  workspaceName: z.string(),
  closedAt: isoDateTime,
  available: nonNegativeMoneyStringSchema,
  /** Held by requests that were running when the workspace was deleted. */
  reserved: nonNegativeMoneyStringSchema,
});
export type ClosedWalletDto = z.infer<typeof closedWalletDtoSchema>;

// ====================================================================== reconciliation
export const ledgerCheckDtoSchema = z.object({
  ok: z.boolean(),
  checkedAt: isoDateTime,
  differences: z.array(
    z.object({
      check: z.string(),
      subject: z.string(),
      expected: moneyStringSchema,
      actual: moneyStringSchema,
    }),
  ),
});
export type LedgerCheckDto = z.infer<typeof ledgerCheckDtoSchema>;
/** While nobody knows which part of a request was metered beyond a bundle; else both are null. Both
 *  are null as well where that part has neither a metered rate nor a hold: there is no worst case. */
const costBoundFields = {
  /** The most the open overflow can have cost at the metered rate. */
  overflowExposure: nonNegativeMoneyStringSchema.nullable().default(null),
  /**
   * The most the whole request can have cost: the exposure plus what is known. A stated
   * `supplierCost` above it needs `confirmAboveBound`. Null with an exposure: another attempt of
   * the request is open as well, or no metered rate is on file, so nothing bounds the total.
   */
  supplierCostBound: nonNegativeMoneyStringSchema.nullable().default(null),
};
/** The operator has seen the bound and states a higher cost all the same. */
const confirmAboveBound = z.boolean().default(false);
export const reconciliationHoldDtoSchema = z.object({
  reservationId: z.string(),
  requestId: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  modelId: z.string(),
  funding: z.enum(['wallet', 'subscription']),
  held: nonNegativeMoneyStringSchema,
  reason: z.string().nullable(),
  createdAt: isoDateTime,
  usageRecordId: z.string().nullable(),
  ...costBoundFields,
});
export type ReconciliationHoldDto = z.infer<typeof reconciliationHoldDtoSchema>;
const statedCount = z.number().int().nonnegative().max(1_000_000_000).default(0);
/** Usage stated by the operator, for example from the provider's dashboard. */
export const statedUsageSchema = z.object({
  inputTokens: statedCount,
  cachedInputTokens: statedCount,
  cacheWriteTokens: statedCount,
  outputTokens: statedCount,
  images: statedCount,
  audioSeconds: z.number().nonnegative().max(1_000_000).default(0),
  videoSeconds: z.number().nonnegative().max(1_000_000).default(0),
  requests: statedCount,
});
export const resolveHoldRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('settle'),
    usage: statedUsageSchema,
    /** Total supplier cost; null = still unknown (the usage record stays pending). */
    supplierCost: usdAmountInputSchema.nullable(),
    confirmAboveBound,
    reason: reasonSchema,
  }),
  z.object({
    action: z.literal('release'),
    supplierCost: usdAmountInputSchema.nullable(),
    confirmAboveBound,
    reason: reasonSchema,
  }),
]);
export type ResolveHoldRequest = z.infer<typeof resolveHoldRequestSchema>;
export const reconciliationUsageDtoSchema = z.object({
  usageRecordId: z.string(),
  requestId: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  modelId: z.string(),
  funding: z.enum(['wallet', 'subscription']),
  createdAt: isoDateTime,
  reasons: z.array(z.string()),
  computedCharge: nonNegativeMoneyStringSchema,
  charged: nonNegativeMoneyStringSchema,
  writtenOff: nonNegativeMoneyStringSchema,
  supplierCost: nonNegativeMoneyStringSchema.nullable(),
  knownSupplierCost: nonNegativeMoneyStringSchema,
  ...costBoundFields,
});
export type ReconciliationUsageDto = z.infer<typeof reconciliationUsageDtoSchema>;
export const resolveUsageRequestSchema = z.object({
  /** Confirmed total supplier cost of the request. */
  supplierCost: usdAmountInputSchema,
  confirmAboveBound,
  /**
   * Usage that was never charged (settled after release): true collects it from the wallet as
   * far as credit allows and writes the rest off; false waives it.
   */
  collectUncharged: z.boolean().default(false),
  reason: reasonSchema,
});
export type ResolveUsageRequest = z.infer<typeof resolveUsageRequestSchema>;
export const resolvedDtoSchema = z.object({
  charged: nonNegativeMoneyStringSchema,
  released: nonNegativeMoneyStringSchema,
  /** Null when a hold without recorded usage was released. */
  usageRecordId: z.string().nullable(),
  reconciliation: z.enum(['none', 'pending']),
});
export type ResolvedDto = z.infer<typeof resolvedDtoSchema>;
