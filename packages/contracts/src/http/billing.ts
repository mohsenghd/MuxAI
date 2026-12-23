// HTTP DTOs of the billing domain. File owner: TERRA (extend freely; ASTRA reviews).
// Wave 1 surface (normative so the web app can be built in parallel):
//   GET  /api/billing/wallet                    -> { data: WalletDto }
//   GET  /api/billing/overview                  -> { data: BillingOverviewDto }
//   GET  /api/billing/transactions?cursor&limit -> page of LedgerTransactionDto
//   GET  /api/billing/usage?cursor&limit        -> page of UsageRecordDto
//   GET  /api/billing/payments?cursor&limit     -> page of PaymentDto
//   POST /api/billing/payments                  createPaymentRequestSchema -> { data: PaymentDto }
//   POST /api/billing/payments/:id/submit       submitPaymentRequestSchema -> { data: PaymentDto }
//   GET  /api/billing/payments/:id              -> { data: PaymentDto }
//   GET  /api/admin/payments?status&cursor&limit -> page of AdminPaymentDto   (operator)
//   POST /api/admin/payments/:id/approve        -> { data: AdminPaymentDto }  (operator, idempotent)
//   POST /api/admin/payments/:id/reject         rejectPaymentRequestSchema -> { data: AdminPaymentDto }
import { z } from 'zod';
import { isoDateTime } from './common.ts';
import {
  moneyStringSchema,
  nonNegativeMoneyStringSchema,
  wholeAmountStringSchema,
} from '../money.ts';

export const walletDtoSchema = z.object({
  available: nonNegativeMoneyStringSchema,
  reserved: nonNegativeMoneyStringSchema,
  /** Current presentation rate: whole TOMAN per 1 USD. */
  tomanPerUsd: wholeAmountStringSchema,
});
export type WalletDto = z.infer<typeof walletDtoSchema>;

export const billingOverviewDtoSchema = z.object({
  wallet: walletDtoSchema,
  /** Metered charges in the last 30 days. */
  spend30d: nonNegativeMoneyStringSchema,
  requests30d: z.number().int().nonnegative(),
  /** One point per UTC day, oldest first. */
  dailySpend: z.array(
    z.object({
      date: z.string(),
      amount: nonNegativeMoneyStringSchema,
      requests: z.number().int(),
    }),
  ),
});
export type BillingOverviewDto = z.infer<typeof billingOverviewDtoSchema>;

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
  usageSource: z.enum(['provider', 'estimated', 'unknown']),
});
export type UsageRecordDto = z.infer<typeof usageRecordDtoSchema>;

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
  /** Credit that approval will add (or added). */
  creditUsd: nonNegativeMoneyStringSchema,
  bankReference: z.string().nullable(),
  hasProof: z.boolean(),
  rejectionReason: z.string().nullable(),
  /** Set for SUBSCRIPTION purpose. */
  subscriptionId: z.string().nullable(),
});
export type PaymentDto = z.infer<typeof paymentDtoSchema>;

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
