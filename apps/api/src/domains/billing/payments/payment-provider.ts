// Seam for a future online gateway. Only the manual bank transfer exists: the customer states a
// reference and an operator confirms the money outside the system.
import { AppError } from '@muxai/contracts';
import { normalizeBankReference } from './bank-reference.ts';

export interface PaymentProvider {
  /** Stored on every payment. */
  readonly id: string;
  /** Who decides that the money arrived. */
  readonly confirmation: 'operator' | 'provider';
  /** Canonical form of the reference the payer submits. Equal payments give equal references. */
  parseReference(raw: string): string;
}

export const PAYMENT_PROVIDER = Symbol.for('muxai.PaymentProvider');

export class ManualBankTransfer implements PaymentProvider {
  readonly id = 'manual_bank_transfer';
  readonly confirmation = 'operator';

  parseReference(raw: string): string {
    const reference = normalizeBankReference(raw);
    if (reference.length < 3) {
      throw AppError.badRequest('INVALID_BANK_REFERENCE', 'The bank reference is too short');
    }
    return reference;
  }
}
