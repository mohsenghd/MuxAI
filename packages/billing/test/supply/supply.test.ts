// Vectors A1 to A7 and A10 of docs/planning/phase2/S06-subscription-accounting.md §10, and the
// edges of each function. A8, A9 and A10 also run against PostgreSQL in apps/api/test/supply/economics.
import { describe, expect, it } from 'vitest';
import type { SupplyExpenseKind } from '@muxai/contracts';
import {
  accountResult,
  allocateRecognizedCost,
  normalizeExchangeRate,
  normalizeOriginalAmount,
  periodDays,
  perMillionUnits,
  planningRate,
  planningUnitCosts,
  purchaseCost,
  ratioBps,
  recognizedExpense,
  recognizedFixedExpense,
  recognizedIncrementalExpense,
  straightLineRecognized,
  targetRevenue,
  toNanoUsd,
  totalLandedCost,
  type ExpenseEntry,
} from '../../src/index.ts';

const USD = 1_000_000_000n;
const START = new Date('2026-01-01T00:00:00Z');
const day = (n: number, ms = 0) => new Date(START.getTime() + n * 86_400_000 + ms);
const entry = (
  kind: SupplyExpenseKind,
  amount: bigint,
  over: Partial<ExpenseEntry> = {},
): ExpenseEntry => ({
  kind,
  amount,
  recognition: 'STRAIGHT_LINE',
  paidAt: START,
  servicePeriodStart: START,
  servicePeriodEnd: day(30),
  ...over,
});
const TERM = [entry('PURCHASE', 100n * USD), entry('PROCUREMENT_TAX', 20n * USD)];

describe('amounts in any currency', () => {
  it('multiplies decimals exactly', () => {
    expect(toNanoUsd('100', null)).toBe(100n * USD);
    expect(toNanoUsd('92.50', '1.08')).toBe(99_900_000_000n);
    // 0.1 x 0.2 is not 0.020000000000000004.
    expect(toNanoUsd('0.1', '0.2')).toBe(20_000_000n);
    expect(toNanoUsd('123456789012.345678901', '0.000000000000000001')).toBe(123n);
  });

  it('rounds half away from zero, so a refund mirrors its payment', () => {
    expect(toNanoUsd('1', '0.0000000005')).toBe(1n);
    expect(toNanoUsd('1', '0.0000000004999')).toBe(0n);
    expect(toNanoUsd('-1', '0.0000000005')).toBe(-1n);
    for (const amount of ['33.333333333', '7.77', '0.000000001']) {
      expect(toNanoUsd(`-${amount}`, '1.23456789')).toBe(-toNanoUsd(amount, '1.23456789'));
    }
  });

  it('normalizes equal numbers to equal strings', () => {
    expect(['7.5', '07.50', '7.500000000'].map(normalizeOriginalAmount)).toEqual(
      Array(3).fill('7.5'),
    );
    expect(['-0.10', '100', '0.000', '-0'].map(normalizeOriginalAmount)).toEqual([
      '-0.1',
      '100',
      '0',
      '0',
    ]);
    expect(normalizeExchangeRate('1.080')).toBe('1.08');
  });

  it('refuses what is not a plain decimal', () => {
    for (const bad of [
      '',
      '1e3',
      '1,5',
      '.5',
      '5.',
      '+1',
      ' 1',
      '1.0000000001',
      'NaN',
      '1234567890123456789',
    ]) {
      expect(() => toNanoUsd(bad, null), bad).toThrow(RangeError);
    }
    for (const bad of ['0', '0.00', '-1', '1e-3', '']) {
      expect(() => toNanoUsd('1', bad), bad).toThrow(RangeError);
    }
  });
});

describe('A1, A2: result of a fully recognized term', () => {
  it('landed 120, profit 110, margin 47.83 %, return 91.67 %', () => {
    expect(purchaseCost(TERM)).toBe(100n * USD);
    expect(totalLandedCost(TERM)).toBe(120n * USD);
    const result = accountResult({
      attributedNetRevenue: 230n * USD,
      recognizedExpense: recognizedFixedExpense(TERM, day(30)),
      incrementalExpense: 0n,
      landedCost: totalLandedCost(TERM),
    });
    expect(result).toEqual({
      grossProfit: 110n * USD,
      grossMarginBps: 4783n,
      returnOnCostBps: 9167n,
    });
  });

  it('landed 120 at a 40 % target needs $200', () => {
    expect(targetRevenue(120n * USD, 4000)).toBe(200_000_000_000n);
  });

  it('refunds and supplier credits lower the landed cost; usage fees are not part of it', () => {
    const entries = [
      ...TERM,
      entry('REFUND', -30n * USD),
      entry('SUPPLIER_CREDIT', -5n * USD),
      entry('INCREMENTAL_USAGE', 7n * USD, { recognition: 'IMMEDIATE' }),
    ];
    expect(totalLandedCost(entries)).toBe(85n * USD);
    expect(recognizedFixedExpense(entries, day(30))).toBe(85n * USD);
    expect(recognizedIncrementalExpense(entries, day(30))).toBe(7n * USD);
  });
});

describe('A3, A4: recognition', () => {
  it('120 over 30 days', () => {
    // Per entry this would be 33,333,333,333 + 6,666,666,666: one nano-USD short.
    expect(recognizedFixedExpense(TERM, day(10))).toBe(40_000_000_000n);
    expect(recognizedFixedExpense(TERM, day(30))).toBe(120_000_000_000n);
  });

  it('1,200 over 365 days', () => {
    const at = (n: number) => straightLineRecognized(1_200n * USD, START, day(365), day(n));
    expect([at(1), at(364), at(365)]).toEqual([
      3_287_671_232n,
      1_196_712_328_767n,
      1_200_000_000_000n,
    ]);
  });

  it('moves once a day and is clamped to the period', () => {
    const at = (date: Date) => straightLineRecognized(30n * USD, START, day(30), date);
    expect([at(day(-5)), at(START), at(day(0, 86_399_999)), at(day(1)), at(day(99))]).toEqual([
      0n,
      0n,
      0n,
      USD,
      30n * USD,
    ]);
  });

  it('counts a started day and still ends at the total', () => {
    const end = day(1, 1);
    expect(periodDays(START, end)).toBe(2n);
    expect(straightLineRecognized(3n, START, end, day(1))).toBe(1n);
    expect(straightLineRecognized(3n, START, end, end)).toBe(3n);
    expect(() => periodDays(START, START)).toThrow(RangeError);
  });

  it('cancels an entry and its reversal at every date', () => {
    const reversed = [entry('PURCHASE', 100n), entry('PURCHASE', -100n)];
    for (let n = 0; n <= 30; n += 1) {
      expect(recognizedExpense(reversed, day(n))).toBe(0n);
      expect(straightLineRecognized(-100n, START, day(30), day(n))).toBe(
        -straightLineRecognized(100n, START, day(30), day(n)),
      );
    }
  });

  it('recognizes an immediate expense on the day it was paid', () => {
    const fee = [entry('VERIFICATION', 5n, { recognition: 'IMMEDIATE', paidAt: day(3) })];
    expect([day(2), day(3), day(40)].map((at) => recognizedExpense(fee, at))).toEqual([0n, 5n, 5n]);
  });
});

describe('A5: planning rate', () => {
  const inputs = { landedCost: 120n * USD, allowance: 100_000_000n, targetUtilizationBps: 6000 };

  it('is $2.00 per 1M tokens', () => {
    expect(planningRate(inputs)).toBe(2_000_000_000n);
    const rate = 2_000_000_000n;
    expect(planningUnitCosts(inputs, 'TOKENS_TOTAL')).toEqual({
      input: rate,
      cachedInput: rate,
      cacheWrite: rate,
      output: rate,
    });
  });

  it('rounds up once', () => {
    // Usable units are 0.9999: rounding them first would divide by zero.
    expect(planningRate({ landedCost: 1n, allowance: 1n, targetUtilizationBps: 9_999 }, 1n)).toBe(
      2n,
    );
    expect(planningRate({ landedCost: 1n, allowance: 3n, targetUtilizationBps: 10_000 })).toBe(
      333_334n,
    );
  });

  it('follows the unit of the quota', () => {
    const of = (unit: Parameters<typeof planningUnitCosts>[1]) =>
      planningUnitCosts(
        { landedCost: 6_000n, allowance: 1_000n, targetUtilizationBps: 6000 },
        unit,
      );
    expect(of('REQUESTS')).toMatchObject({ input: 0n, output: 0n, perRequest: 10n });
    expect(of('IMAGES')).toMatchObject({ perImage: 10n });
    expect(of('AUDIO_MS')).toMatchObject({ perAudioSecond: 10_000n });
    expect(of('TOKENS_OUTPUT')).toMatchObject({ input: 0n, output: 10_000_000n });
    expect(of('CREDITS')).toBeNull();
  });

  it('refuses an empty allowance or target', () => {
    expect(() => planningRate({ ...inputs, allowance: 0n })).toThrow(RangeError);
    expect(() => planningRate({ ...inputs, targetUtilizationBps: 0 })).toThrow(RangeError);
    expect(() => planningRate({ ...inputs, targetUtilizationBps: 10_001 })).toThrow(RangeError);
  });
});

describe('A6, A7: allocation', () => {
  const share = (id: string, consumedUnits: bigint, cap: bigint | null = null) => ({
    id,
    consumedUnits,
    cap,
  });

  it('A6: 100 over three equal models', () => {
    const cap = 50n * USD;
    const result = allocateRecognizedCost(100n * USD, [
      share('c', 5n, cap),
      share('a', 5n, cap),
      share('b', 5n, cap),
    ]);
    expect(result).toEqual({
      allocations: [
        { id: 'c', amount: 33_333_333_333n },
        { id: 'a', amount: 33_333_333_334n },
        { id: 'b', amount: 33_333_333_333n },
      ],
      unusedCapacityCost: 0n,
    });
  });

  it('A7: zero usage', () => {
    for (const shares of [[], [share('a', 0n)]]) {
      const result = allocateRecognizedCost(100n * USD, shares);
      expect(result.unusedCapacityCost).toBe(100n * USD);
      expect(result.allocations.every((a) => a.amount === 0n)).toBe(true);
    }
    expect(
      accountResult({
        attributedNetRevenue: 0n,
        recognizedExpense: 100n,
        incrementalExpense: 0n,
        landedCost: 0n,
      }),
    ).toEqual({ grossProfit: -100n, grossMarginBps: null, returnOnCostBps: null });
    expect(perMillionUnits(100n, 0n)).toBeNull();
    expect(perMillionUnits(100n, 50n)).toBe(2_000_000n);
  });

  it('reports the cost above the caps as unused capacity', () => {
    const result = allocateRecognizedCost(100n, [share('a', 3n, 30n), share('b', 1n, 100n)]);
    expect(result).toEqual({
      allocations: [
        { id: 'a', amount: 30n },
        { id: 'b', amount: 25n },
      ],
      unusedCapacityCost: 45n,
    });
  });

  it('always adds up exactly', () => {
    let seed = 7n;
    const next = (limit: bigint) => (seed = (seed * 48_271n) % 2_147_483_647n) % limit;
    for (let round = 0; round < 500; round += 1) {
      const recognized = next(1_000_000n) * next(1_000_000n);
      const shares = Array.from({ length: Number(next(8n)) }, (_, i) =>
        share(`m${String(i)}`, next(1_000n), next(2n) === 0n ? null : next(100_000_000_000n)),
      );
      const { allocations, unusedCapacityCost } = allocateRecognizedCost(recognized, shares);
      const total = allocations.reduce((sum, a) => sum + a.amount, 0n);
      expect(total + unusedCapacityCost).toBe(recognized);
      expect(unusedCapacityCost).toBeGreaterThanOrEqual(0n);
      allocations.forEach((a, i) => {
        const cap = shares[i]?.cap ?? null;
        if (cap !== null) expect(a.amount).toBeLessThanOrEqual(cap);
      });
    }
  });

  it('keeps a net credit on the unused line and refuses duplicate IDs', () => {
    expect(allocateRecognizedCost(-5n, [share('a', 1n)])).toEqual({
      allocations: [{ id: 'a', amount: 0n }],
      unusedCapacityCost: -5n,
    });
    expect(() => allocateRecognizedCost(5n, [share('a', 1n), share('a', 1n)])).toThrow(RangeError);
  });
});

describe('ratios', () => {
  it('round half up, also below zero', () => {
    expect(ratioBps(110n, 230n)).toBe(4783n);
    expect(ratioBps(110n, 120n)).toBe(9167n);
    expect(ratioBps(1n, 20_000n)).toBe(1n);
    expect(ratioBps(-1n, 20_000n)).toBe(0n);
    expect(ratioBps(1n, 0n)).toBeNull();
  });
});
