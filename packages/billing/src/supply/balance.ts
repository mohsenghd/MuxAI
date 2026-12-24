// Balances as sellers report them: decimal text in the seller's currency. Exact, and never converted
// here: an amount in another currency says nothing about USD without a rate an operator has set.
import type { NanoUsd } from '@muxai/contracts';
import { divHalfUp } from '../integer.ts';

const AMOUNT = /^-?\d{1,30}(\.\d{1,18})?$/;
const SCALE = 18; // non-money: fraction digits of the common scale

export const isBalanceAmount = (value: string): boolean => AMOUNT.test(value);

/** The amount in units of 10^-18 of its currency. */
function scaled(value: string): bigint {
  if (!isBalanceAmount(value)) throw new RangeError('not a decimal amount');
  const negative = value.startsWith('-');
  const [whole = '', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const digits = BigInt(whole + fraction.padEnd(SCALE, '0'));
  return negative ? -digits : digits;
}

function text(amount: bigint): string {
  const digits = (amount < 0n ? -amount : amount).toString().padStart(SCALE + 1, '0');
  const fraction = digits.slice(-SCALE).replace(/0+$/, '');
  return `${amount < 0n ? '-' : ''}${digits.slice(0, -SCALE)}${fraction ? `.${fraction}` : ''}`;
}

/** An amount in USD as nano-USD, rounded half up. For other currencies there is no such figure. */
export const usdBalanceToNano = (value: string): NanoUsd => divHalfUp(scaled(value), 10n ** 9n);

export interface BalanceMovement {
  opening: string;
  closing: string;
  /** Sum of the falls between one report and the next: at least what was spent. */
  decrease: string;
  /** Sum of the rises. Not zero = money came in, so what was spent meanwhile is not known. */
  increase: string;
}

/** Reported totals of one currency, oldest first. `null` with fewer than two: nothing moved yet. */
export function balanceMovement(totals: readonly string[]): BalanceMovement | null {
  const [first, ...rest] = totals.map(scaled);
  if (first === undefined || rest.length === 0) return null;
  let previous = first;
  let decrease = 0n;
  let increase = 0n;
  for (const total of rest) {
    if (total < previous) decrease += previous - total;
    else increase += total - previous;
    previous = total;
  }
  return {
    opening: text(first),
    closing: text(previous),
    decrease: text(decrease),
    increase: text(increase),
  };
}
