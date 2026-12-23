// Supplier payments in any currency to nano-USD. Decimal digits in, bigint out: a payment never
// passes through a floating-point number.
import { NANO_PER_USD } from '@muxai/contracts';
import type { NanoUsd } from '@muxai/contracts';
import { divHalfUp } from '../integer.ts';

/** Exact decimal: `digits` / 10^`scale`. */
interface Decimal {
  digits: bigint;
  scale: number; // non-money: number of fraction digits
}

const AMOUNT = /^-?\d{1,18}(\.\d{1,9})?$/;
const RATE = /^\d{1,12}(\.\d{1,18})?$/;

function parse(value: string, format: RegExp, label: string): Decimal {
  if (!format.test(value)) throw new RangeError(`${label} is not a decimal in the accepted range`);
  const [whole = '', fraction = ''] = value.split('.');
  return { digits: BigInt(whole + fraction), scale: fraction.length };
}

/** Shortest form of the same number ("07.50" is "7.5"), so equal amounts are equal strings. */
function normalize({ digits, scale }: Decimal): string {
  const text = (digits < 0n ? -digits : digits).toString().padStart(scale + 1, '0');
  const whole = text.slice(0, text.length - scale);
  const fraction = text.slice(text.length - scale).replace(/0+$/, '');
  return `${digits < 0n ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** At most 18 whole and 9 fraction digits; may be negative. */
export const normalizeOriginalAmount = (value: string): string =>
  normalize(parse(value, AMOUNT, 'amount'));

/** At most 12 whole and 18 fraction digits; must be positive. */
export function normalizeExchangeRate(value: string): string {
  const rate = parse(value, RATE, 'exchange rate');
  if (rate.digits === 0n) throw new RangeError('exchange rate must be positive');
  return normalize(rate);
}

/**
 * original x rate in nano-USD. The exact product is divided once and rounded half away from zero,
 * so a refund or reversal of the same amount is exactly the opposite figure.
 * `rateToUsd` is USD per one unit of the currency; `null` = the amount is already USD.
 */
export function toNanoUsd(originalAmount: string, rateToUsd: string | null): NanoUsd {
  const amount = parse(originalAmount, AMOUNT, 'amount');
  const rate = parse(rateToUsd ?? '1', RATE, 'exchange rate');
  if (rate.digits === 0n) throw new RangeError('exchange rate must be positive');
  const negative = amount.digits < 0n;
  const magnitude = (negative ? -amount.digits : amount.digits) * rate.digits * NANO_PER_USD;
  const rounded = divHalfUp(magnitude, 10n ** BigInt(amount.scale + rate.scale));
  return negative ? -rounded : rounded;
}
