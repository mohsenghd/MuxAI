// TOMAN <-> USD. The rate is whole TOMAN per 1 USD. IRR is never accepted here.
import { BPS_DENOMINATOR, NANO_PER_USD } from '@muxai/contracts';
import type { NanoUsd } from '@muxai/contracts';
import { assertBps, divCeil, divFloor, divHalfUp } from './integer.ts';

/** floor(toman x 1e9 / rate) */
export function tomanToNanoUsd(toman: bigint, tomanPerUsd: bigint): NanoUsd {
  if (toman < 0n) throw new RangeError('TOMAN amount must not be negative');
  if (tomanPerUsd <= 0n) throw new RangeError('exchange rate must be positive');
  return divFloor(toman * NANO_PER_USD, tomanPerUsd);
}

export interface TaxLine {
  taxToman: bigint;
  totalToman: bigint;
}

/** Tax presentation on an invoice, half up to a whole TOMAN. Never part of the credit. */
export function taxForAmount(amountToman: bigint, taxBps: number): TaxLine {
  if (amountToman < 0n) throw new RangeError('TOMAN amount must not be negative');
  const taxToman = divHalfUp(amountToman * assertBps(taxBps, 10_000, 'tax'), BPS_DENOMINATOR);
  return { taxToman, totalToman: amountToman + taxToman };
}

/** Whole TOMAN to ask for a USD price: rounds up, so the converted payment always covers it. */
export function nanoUsdToToman(amount: NanoUsd, tomanPerUsd: bigint): bigint {
  if (amount < 0n) throw new RangeError('amount must not be negative');
  if (tomanPerUsd <= 0n) throw new RangeError('exchange rate must be positive');
  return divCeil(amount * tomanPerUsd, NANO_PER_USD);
}
