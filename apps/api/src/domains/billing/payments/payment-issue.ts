// Creating a payment request: the only place where the rate, tax and value are fixed.
import { AppError, type NanoUsd } from '@muxai/contracts';
import { nanoUsdToToman, taxForAmount, tomanToNanoUsd } from '@muxai/billing';
import type { BillingInterval, BillingSettings, Prisma } from '@muxai/database';
import type { Tx } from '../database.ts';

const MAX_BIGINT = 9_223_372_036_854_775_807n;

export const WITH_PLAN = { planVersion: true } satisfies Prisma.PaymentInclude;
export type PaymentRow = Prisma.PaymentGetPayload<{ include: typeof WITH_PLAN }>;

export type PaymentPurposeInput =
  | { purpose: 'TOPUP'; amountToman: bigint }
  | {
      purpose: 'SUBSCRIPTION';
      price: NanoUsd;
      subscriptionId: string;
      planVersionId: string;
      interval: BillingInterval;
    };

export function issuePayment(
  tx: Tx,
  settings: Pick<BillingSettings, 'tomanPerUsd' | 'taxBps'>,
  input: PaymentPurposeInput & { workspaceId: string; requestedByUserId: string | null; at: Date },
): Promise<PaymentRow> {
  const { tomanPerUsd, taxBps } = settings;
  const topup = input.purpose === 'TOPUP';
  const amountToman = topup ? input.amountToman : nanoUsdToToman(input.price, tomanPerUsd);
  const creditAmount = topup ? tomanToNanoUsd(amountToman, tomanPerUsd) : input.price;
  const { taxToman, totalToman } = taxForAmount(amountToman, taxBps);
  if (creditAmount <= 0n || creditAmount > MAX_BIGINT || totalToman > MAX_BIGINT) {
    throw AppError.badRequest('INVALID_AMOUNT', 'The amount is out of range');
  }
  return tx.payment.create({
    data: {
      workspaceId: input.workspaceId,
      purpose: input.purpose,
      amountToman,
      taxBps,
      taxToman,
      totalToman,
      tomanPerUsd,
      creditAmount,
      requestedByUserId: input.requestedByUserId,
      createdAt: input.at,
      ...(topup
        ? {}
        : {
            subscriptionId: input.subscriptionId,
            planVersionId: input.planVersionId,
            interval: input.interval,
          }),
    },
    include: WITH_PLAN,
  });
}
