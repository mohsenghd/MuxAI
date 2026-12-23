// Period boundaries, consumption units and the arithmetic behind forecasts and purchase advice.
import { describe, expect, it } from 'vitest';
import { QUOTA_UNITS } from '@muxai/contracts';
import {
  allowanceWithin,
  consumedUnits,
  dailyAverage,
  fixedExpenseBefore,
  incrementalExpenseBefore,
  projectForward,
  purchaseNeed,
  supplierCostOf,
  totalTokens,
  type BillableQuantities,
  type ExpenseEntry,
} from '../../src/index.ts';

const day = (n: number) => new Date(Date.UTC(2027, 0, 1 + n));
const entry = (over: Partial<ExpenseEntry>): ExpenseEntry => ({
  kind: 'PURCHASE',
  amount: 100n,
  recognition: 'IMMEDIATE',
  paidAt: day(0),
  servicePeriodStart: null,
  servicePeriodEnd: null,
  ...over,
});

describe('cost of a period', () => {
  it('counts a payment made exactly at the boundary in the later period', () => {
    const entries = [entry({ paidAt: day(31) }), entry({ kind: 'INCREMENTAL_USAGE', amount: 7n })];
    expect(fixedExpenseBefore(entries, day(31))).toBe(0n);
    expect(fixedExpenseBefore(entries, new Date(day(31).getTime() + 1))).toBe(100n);
    expect(incrementalExpenseBefore(entries, day(0))).toBe(0n);
    expect(incrementalExpenseBefore(entries, day(1))).toBe(7n);
  });

  it('adds up over adjacent periods whatever the boundaries are', () => {
    const entries = [
      entry({
        amount: 1_000_000_007n,
        recognition: 'STRAIGHT_LINE',
        servicePeriodStart: day(5),
        servicePeriodEnd: day(95),
      }),
      entry({ kind: 'REFUND', amount: -333n, paidAt: day(60) }),
    ];
    const cuts = [0, 31, 59, 60, 90, 120].map(day);
    const parts = cuts
      .slice(1)
      .map((cut, i) => fixedExpenseBefore(entries, cut) - fixedExpenseBefore(entries, cuts[i]!));
    expect(parts.reduce((a, b) => a + b, 0n)).toBe(1_000_000_007n - 333n);
    expect(parts[0]).toBe((1_000_000_007n * 26n) / 90n);
  });
});

describe('consumption', () => {
  const q: BillableQuantities = {
    inputTokens: 1n,
    cachedInputTokens: 2n,
    cacheWriteTokens: 4n,
    outputTokens: 8n,
    images: 16n,
    audioMs: 32n,
    videoMs: 64n,
    requests: 128n,
  };
  it('is stated in the unit of the allowance, or not at all', () => {
    expect(totalTokens(q)).toBe(15n);
    expect(Object.fromEntries(QUOTA_UNITS.map((unit) => [unit, consumedUnits(q, unit)]))).toEqual({
      REQUESTS: 128n,
      TOKENS_TOTAL: 15n,
      TOKENS_INPUT: 7n,
      TOKENS_OUTPUT: 8n,
      INFERENCE_UNITS: null,
      IMAGES: 16n,
      AUDIO_MS: 32n,
      VIDEO_MS: 64n,
      CREDITS: null,
      CUSTOM: null,
    });
  });
  it('is priced once for the sum, rounded half up', () => {
    const unit = { input: 500_000n, cachedInput: 0n, cacheWrite: 0n, output: 0n };
    const one = { ...q, cachedInputTokens: 0n, cacheWriteTokens: 0n, outputTokens: 0n };
    const costs = { ...unit, perImage: 0n, perAudioSecond: 0n, perVideoSecond: 0n };
    expect(supplierCostOf(one, costs)).toBe(1n);
    expect(supplierCostOf({ ...one, inputTokens: 3n }, costs)).toBe(2n);
  });
});

describe('forecast', () => {
  it('keeps the pace of the observation, divided once', () => {
    expect(dailyAverage(10n, day(0), day(3))).toBe(3n);
    expect(dailyAverage(5n, day(0), day(0))).toBeNull();
    // 10 in 3 days is 20 in the next 6; from the rounded average it would be 18.
    expect(projectForward(10n, { from: day(0), to: day(3) }, day(9))).toBe(20n);
    expect(projectForward(10n, { from: day(0), to: day(3) }, day(2))).toBe(0n);
    expect(projectForward(0n, { from: day(0), to: day(3) }, day(9))).toBe(0n);
    expect(() => projectForward(1n, { from: day(0), to: day(0) }, day(9))).toThrow(RangeError);
  });

  it('takes the part of an allowance inside a horizon', () => {
    const term = { start: day(0), end: day(30) };
    expect(allowanceWithin(300n, term, day(10), day(40))).toBe(200n);
    expect(allowanceWithin(300n, term, day(-5), day(60))).toBe(300n);
    expect(allowanceWithin(300n, term, day(30), day(60))).toBe(0n);
  });

  it('recommends whole subscriptions for demand plus reserve', () => {
    const base = {
      demandUnits: 1_000n,
      reserveBps: 2_000,
      availableUnits: 500n,
      unitsPerSubscription: 300n,
    };
    expect(purchaseNeed(base)).toEqual({
      requiredUnits: 1_200n,
      shortageUnits: 700n,
      quantity: 3n,
    });
    expect(purchaseNeed({ ...base, availableUnits: 1_200n })).toMatchObject({
      shortageUnits: 0n,
      quantity: 0n,
    });
    expect(purchaseNeed({ ...base, unitsPerSubscription: null }).quantity).toBeNull();
    expect(purchaseNeed({ ...base, unitsPerSubscription: 0n }).quantity).toBeNull();
    expect(purchaseNeed({ ...base, demandUnits: 0n, unitsPerSubscription: null }).quantity).toBe(
      0n,
    );
  });
});
