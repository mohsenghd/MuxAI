// Integer helpers. Money and quantities stay strings and BigInt; nothing becomes a float.
/** Share of the largest value in basis points, for bar lengths. */
export function shareBps(value: string, max: bigint): number {
  return max === 0n ? 0 : Number((BigInt(value) * 10_000n) / max);
}
