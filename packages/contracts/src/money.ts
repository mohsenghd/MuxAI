// Money is integer nano-USD (bigint) end to end. 1 USD = 1,000,000,000 nUSD.
// In JSON, money is a decimal USD string with exactly nine fraction digits. Never a number.
import { z } from 'zod';

export type NanoUsd = bigint;

export const NANO_PER_USD = 1_000_000_000n;
export const TOKENS_PER_PRICE_UNIT = 1_000_000n; // unit prices are nUSD per 1M tokens
export const BPS_DENOMINATOR = 10_000n;

const MONEY_STRING = /^-?\d+\.\d{9}$/;

/** Format nano-USD as the wire representation, e.g. 10_000_000_000n -> "10.000000000". */
export function formatNanoUsd(amount: NanoUsd): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = abs / NANO_PER_USD;
  const fraction = (abs % NANO_PER_USD).toString().padStart(9, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}

/** Parse the wire representation. Throws on anything that is not exactly nine fraction digits. */
export function parseNanoUsd(value: string): NanoUsd {
  if (!MONEY_STRING.test(value)) {
    throw new Error(`Invalid money string: ${JSON.stringify(value)}`);
  }
  const negative = value.startsWith('-');
  const [whole, fraction] = (negative ? value.slice(1) : value).split('.') as [string, string];
  const amount = BigInt(whole) * NANO_PER_USD + BigInt(fraction);
  return negative ? -amount : amount;
}

/**
 * Parse a human-entered USD decimal ("10", "10.5", "0.000001") into nano-USD.
 * Rejects more than nine fraction digits rather than rounding silently.
 */
export function usdDecimalToNano(value: string): NanoUsd {
  const match = /^(-?)(\d+)(?:\.(\d{1,9}))?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid USD decimal: ${JSON.stringify(value)}`);
  const [, sign, whole, fraction = ''] = match as unknown as [string, string, string, string?];
  const amount = BigInt(whole) * NANO_PER_USD + BigInt(fraction.padEnd(9, '0'));
  return sign === '-' ? -amount : amount;
}

/** Wire schema for a money amount (may be negative). */
export const moneyStringSchema = z.string().regex(MONEY_STRING, 'money must be a USD string with 9 fraction digits');
/** Wire schema for a non-negative money amount. */
export const nonNegativeMoneyStringSchema = z
  .string()
  .regex(/^\d+\.\d{9}$/, 'money must be a non-negative USD string with 9 fraction digits');
export type MoneyString = z.infer<typeof moneyStringSchema>;

/** Upper bound of one amount typed by a person: $10,000,000. */
export const MAX_INPUT_AMOUNT_NANO = 10_000_000_000_000_000n;
/**
 * Request schema for money typed by a person: "2", "2.5" and "2.500000000" are the same amount.
 * At most nine fraction digits (never rounded), no sign, no exponent, never a JSON number. The
 * parsed value is the wire form with nine digits. Zero is allowed; see the positive variant.
 */
export const usdAmountInputSchema = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,9})?$/, {
    error: 'must be a USD amount with at most 9 fraction digits',
    // Checks on the surrounding object must not see an amount that is not one.
    abort: true,
  })
  .transform((value) => formatNanoUsd(usdDecimalToNano(value)))
  .refine((value) => parseNanoUsd(value) <= MAX_INPUT_AMOUNT_NANO, 'amount is out of range');
export const positiveUsdAmountInputSchema = usdAmountInputSchema.refine(
  (value) => parseNanoUsd(value) > 0n,
  'amount must be positive',
);

export const currencySchema = z.enum(['USD', 'TOMAN', 'IRR']);
export type Currency = z.infer<typeof currencySchema>;

/** Whole-number amounts in a non-USD currency travel as digit strings (they can exceed 2^53). */
export const wholeAmountStringSchema = z.string().regex(/^\d+$/, 'must be a whole number string');
