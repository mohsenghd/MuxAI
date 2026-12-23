// Integer helpers. Money and quantities stay strings and BigInt; nothing becomes a float.
import { moneyToNano, nanoToMoneyString } from '@muxai/ui';

/** Money per one million tokens, rounded half up; `null` without tokens. */
export function perMillionTokens(money: string, tokens: string): string | null {
  const count = BigInt(tokens);
  if (count === 0n) return null;
  const nano = moneyToNano(money);
  const abs = nano < 0n ? -nano : nano;
  const value = (abs * 2_000_000n + count) / (count * 2n);
  return nanoToMoneyString(nano < 0n ? -value : value);
}

/** Share of the largest value in basis points, for bar lengths. */
export function shareBps(value: string, max: bigint): number {
  return max === 0n ? 0 : Number((BigInt(value) * 10_000n) / max);
}
