import { describe, expect, it } from 'vitest';
import {
  countToBigInt,
  divCeil,
  divFloor,
  divHalfUp,
  secondsToMillis,
  taxForAmount,
  tomanToNanoUsd,
} from '../src/index.ts';

describe('integer division', () => {
  it.each([
    [7n, 2n, 3n, 4n, 4n],
    [6n, 2n, 3n, 3n, 3n],
    [1n, 3n, 0n, 1n, 0n],
    [2n, 3n, 0n, 1n, 1n],
    [-7n, 2n, -4n, -3n, -3n],
    [0n, 5n, 0n, 0n, 0n],
  ])('%s / %s', (n, d, floor, ceil, halfUp) => {
    expect(divFloor(n, d)).toBe(floor);
    expect(divCeil(n, d)).toBe(ceil);
    expect(divHalfUp(n, d)).toBe(halfUp);
  });

  it('rejects a non-positive denominator', () => {
    for (const fn of [divFloor, divCeil, divHalfUp]) {
      expect(() => fn(1n, 0n)).toThrow(RangeError);
      expect(() => fn(1n, -1n)).toThrow(RangeError);
    }
  });

  it('rejects invalid counts and durations', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => countToBigInt(bad)).toThrow(RangeError);
    }
    for (const bad of [-0.1, -0.0001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => secondsToMillis(bad)).toThrow(RangeError);
    }
    expect(secondsToMillis(1.1)).toBe(1100n);
  });
});

describe('TOMAN conversion', () => {
  it('Test C vector: 3,000,000 TOMAN at 300,000 is exactly $10', () => {
    expect(tomanToNanoUsd(3_000_000n, 300_000n)).toBe(10_000_000_000n);
  });

  it('rounds down', () => {
    expect(tomanToNanoUsd(1n, 300_000n)).toBe(3_333n);
    expect(tomanToNanoUsd(2n, 300_000n)).toBe(6_666n);
  });

  it('is exact far beyond the safe integer range', () => {
    expect(tomanToNanoUsd(9_007_199_254_740_993n, 1n)).toBe(9_007_199_254_740_993_000_000_000n);
  });

  it('rejects invalid input', () => {
    expect(() => tomanToNanoUsd(-1n, 300_000n)).toThrow(RangeError);
    expect(() => tomanToNanoUsd(1n, 0n)).toThrow(RangeError);
  });

  it('computes the tax line without touching the base amount', () => {
    expect(taxForAmount(3_000_000n, 1000)).toEqual({ taxToman: 300_000n, totalToman: 3_300_000n });
    expect(taxForAmount(5n, 1000)).toEqual({ taxToman: 1n, totalToman: 6n });
    expect(taxForAmount(4n, 1000)).toEqual({ taxToman: 0n, totalToman: 4n });
    expect(taxForAmount(100n, 0)).toEqual({ taxToman: 0n, totalToman: 100n });
    expect(() => taxForAmount(100n, 0.5)).toThrow(RangeError);
  });
});
