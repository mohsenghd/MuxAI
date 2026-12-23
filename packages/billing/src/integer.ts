// Exact integer helpers. Every division in money code goes through one of these, so the
// rounding direction is always explicit.

function assertDivisor(denominator: bigint): void {
  if (denominator <= 0n) throw new RangeError('denominator must be positive');
}

/** Rounds toward negative infinity. */
export function divFloor(numerator: bigint, denominator: bigint): bigint {
  assertDivisor(denominator);
  const quotient = numerator / denominator;
  return numerator % denominator < 0n ? quotient - 1n : quotient;
}

/** Rounds toward positive infinity. */
export function divCeil(numerator: bigint, denominator: bigint): bigint {
  return -divFloor(-numerator, denominator);
}

/** Rounds to nearest; exact halves go up. */
export function divHalfUp(numerator: bigint, denominator: bigint): bigint {
  assertDivisor(denominator);
  return divFloor(2n * numerator + denominator, 2n * denominator);
}

/** Convert a usage count (never money) to bigint. Rejects negative, fractional and unsafe values. */
export function countToBigInt(count: number, label = 'count'): bigint {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return BigInt(count);
}

/** Convert a duration in seconds (never money) to whole milliseconds, the billed resolution. */
export function secondsToMillis(seconds: number, label = 'seconds'): bigint {
  const millis = Math.round(seconds * 1000); // non-money: duration
  if (!Number.isSafeInteger(millis) || seconds < 0) {
    throw new RangeError(`${label} must be a non-negative duration`);
  }
  return BigInt(millis);
}

export function assertBps(bps: number, max: number, label = 'basis points'): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > max) {
    throw new RangeError(`${label} must be an integer between 0 and ${String(max)}`);
  }
  return BigInt(bps);
}
