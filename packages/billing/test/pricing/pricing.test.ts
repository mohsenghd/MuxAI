import { describe, expect, it } from 'vitest';
import { emptyUsage } from '@muxai/contracts';
import type { NormalizedUsage, UnitPrices } from '@muxai/contracts';
import {
  billableQuantities,
  customerCharge,
  discountedPrices,
  grossMarginBps,
  grossProfit,
  isZeroUsage,
  landedCost,
  maxLandedUnitCosts,
  maximumAuthorizedCost,
  maximumLandedCost,
  minimumSellingPrice,
  supplierCost,
  unpricedDimensions,
  unpricedEstimateDimensions,
} from '../../src/index.ts';

const prices: UnitPrices = {
  input: 150_000_000n,
  cachedInput: 75_000_000n,
  cacheWrite: 187_500_000n,
  output: 600_000_000n,
};
const usage = (over: Partial<NormalizedUsage>): NormalizedUsage => ({
  ...emptyUsage('provider'),
  ...over,
});

describe('Test J — pricing', () => {
  it('landed $0.30 at a 40 % gross margin sells for at least $0.50', () => {
    expect(minimumSellingPrice(300_000_000n, 4000)).toBe(500_000_000n);
  });

  it('is margin, not markup', () => {
    expect(minimumSellingPrice(300_000_000n, 4000)).not.toBe(420_000_000n);
    expect(grossMarginBps(500_000_000n, 300_000_000n)).toBe(4000n);
    expect(grossMarginBps(420_000_000n, 300_000_000n)).toBe(2857n);
  });
});

describe('request cost', () => {
  it('rounding vector: 7 tokens at $0.15 per 1M is 1,050 nUSD', () => {
    expect(customerCharge(usage({ inputTokens: 7 }), prices)).toBe(1_050n);
  });

  it('sums numerators and divides once', () => {
    const p: UnitPrices = { input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 1n };
    // Four categories of 0.25 nUSD each: 1 nUSD, not 4 from rounding each up.
    const u = usage({
      inputTokens: 250_000,
      cachedInputTokens: 250_000,
      cacheWriteTokens: 250_000,
      outputTokens: 250_000,
    });
    expect(customerCharge(u, p)).toBe(1n);
  });

  it('rounds the customer up and the supplier half up', () => {
    const p: UnitPrices = { input: 1n, cachedInput: 0n, cacheWrite: 0n, output: 0n };
    expect(customerCharge(usage({ inputTokens: 1 }), p)).toBe(1n);
    expect(supplierCost(usage({ inputTokens: 499_999 }), p)).toBe(0n);
    expect(supplierCost(usage({ inputTokens: 500_000 }), p)).toBe(1n);
    expect(customerCharge(usage({ inputTokens: 1_000_001 }), p)).toBe(2n);
  });

  it('never bills reasoning tokens a second time', () => {
    const base = customerCharge(usage({ outputTokens: 100 }), prices);
    expect(customerCharge(usage({ outputTokens: 100, reasoningTokens: 80 }), prices)).toBe(base);
  });

  it('prices images, durations and requests', () => {
    const p: UnitPrices = {
      ...prices,
      perImage: 40_000_000n,
      perAudioSecond: 100_000n,
      perVideoSecond: 50_000_000n,
      perRequest: 1_000n,
    };
    const u = usage({ images: 2, audioSeconds: 1.5, videoSeconds: 4, requests: 1 });
    expect(customerCharge(u, p)).toBe(80_000_000n + 150_000n + 200_000_000n + 1_000n);
  });

  it('reports consumed dimensions without a price instead of treating them as free', () => {
    expect(
      unpricedDimensions(billableQuantities(usage({ images: 1, videoSeconds: 1 })), prices),
    ).toEqual(['perImage', 'perVideoSecond']);
    expect(unpricedDimensions(billableQuantities(usage({ inputTokens: 5 })), prices)).toEqual([]);
    expect(
      unpricedEstimateDimensions({ inputTokens: 0, maxOutputTokens: 0, audioSeconds: 2 }, prices),
    ).toEqual(['perAudioSecond']);
  });

  it('rejects invalid usage and negative prices', () => {
    expect(() => customerCharge(usage({ inputTokens: -1 }), prices)).toThrow(RangeError);
    expect(() => customerCharge(usage({ outputTokens: 1.5 }), prices)).toThrow(RangeError);
    expect(() => customerCharge(usage({ inputTokens: 1 }), { ...prices, input: -1n })).toThrow(
      RangeError,
    );
  });

  it('knows zero usage', () => {
    expect(isZeroUsage(usage({ requests: 1 }))).toBe(true);
    expect(isZeroUsage(usage({ outputTokens: 1 }))).toBe(false);
  });
});

describe('maximum authorized cost', () => {
  it('takes all input at the dearest input-side price', () => {
    expect(
      maximumAuthorizedCost({ inputTokens: 1_000_000, maxOutputTokens: 1_000_000 }, prices),
    ).toBe(187_500_000n + 600_000_000n);
  });

  it('bounds the charge for every split of the estimated input', () => {
    const max = maximumAuthorizedCost({ inputTokens: 1_001, maxOutputTokens: 333 }, prices);
    for (let cached = 0; cached <= 1_001; cached += 77) {
      for (let write = 0; write <= 1_001 - cached; write += 91) {
        const u = usage({
          inputTokens: 1_001 - cached - write,
          cachedInputTokens: cached,
          cacheWriteTokens: write,
          outputTokens: 333,
          requests: 1,
        });
        expect(customerCharge(u, prices) <= max).toBe(true);
      }
    }
  });
});

describe('margin', () => {
  it('adds procurement fees to the landed cost', () => {
    expect(landedCost(280_000_000n, 20_000_000n)).toBe(300_000_000n);
    expect(grossProfit(500_000_000n, 300_000_000n)).toBe(200_000_000n);
  });

  it('is undefined without revenue and may be negative', () => {
    expect(grossMarginBps(0n, 5n)).toBeNull();
    expect(grossMarginBps(100n, 150n)).toBe(-5000n);
  });

  it('rounds the minimum price up and rejects impossible targets', () => {
    expect(minimumSellingPrice(1n, 4000)).toBe(2n);
    expect(minimumSellingPrice(0n, 4000)).toBe(0n);
    expect(minimumSellingPrice(100n, 0)).toBe(100n);
    expect(() => minimumSellingPrice(1n, 10_000)).toThrow(RangeError);
    expect(() => minimumSellingPrice(1n, 0.4)).toThrow(RangeError);
  });

  it('the guard is the exact inverse of the minimum price', () => {
    for (const bps of [0, 1, 1234, 3333, 4000, 9999]) {
      for (let price = 0n; price < 60n; price += 1n) {
        const cap = maximumLandedCost(price, bps);
        expect(minimumSellingPrice(cap, bps) <= price).toBe(true);
        expect(minimumSellingPrice(cap + 1n, bps) > price).toBe(true);
      }
    }
  });

  it('derives the guard per dimension and leaves unpriced dimensions absent', () => {
    expect(maxLandedUnitCosts({ ...prices, perImage: 500_000_000n }, 4000)).toEqual({
      input: 90_000_000n,
      cachedInput: 45_000_000n,
      cacheWrite: 112_500_000n,
      output: 360_000_000n,
      perImage: 300_000_000n,
    });
  });
});

describe('discountedPrices', () => {
  it('takes basis points off every price, rounding each up', () => {
    expect(discountedPrices({ ...prices, input: 3n, perImage: 101n }, 5_000)).toEqual({
      input: 2n,
      cachedInput: 37_500_000n,
      cacheWrite: 93_750_000n,
      output: 300_000_000n,
      perImage: 51n,
    });
    expect(discountedPrices(prices, 0)).toEqual(prices);
  });
});
