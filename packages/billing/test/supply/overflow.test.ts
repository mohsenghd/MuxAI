// Metered use beyond a prepaid amount, and balances as sellers report them.
import { describe, expect, it } from 'vitest';
import type { UnitPrices } from '@muxai/contracts';
import {
  accountResult,
  balanceMovement,
  isBalanceAmount,
  meteredCost,
  prepaidRemainingValue,
  usdBalanceToNano,
  withoutPart,
  worstCaseOverflowCost,
  type BillableQuantities,
} from '../../src/index.ts';

const USD = 1_000_000_000n;
const NONE: BillableQuantities = {
  inputTokens: 0n,
  cachedInputTokens: 0n,
  cacheWriteTokens: 0n,
  outputTokens: 0n,
  images: 0n,
  audioMs: 0n,
  videoMs: 0n,
  requests: 0n,
};
/** $0.60 in, $0.11 cached, $2.20 out per 1M tokens. */
const RATE: UnitPrices = {
  input: 600_000_000n,
  cachedInput: 110_000_000n,
  cacheWrite: 0n,
  output: 2_200_000_000n,
};

describe('metered part of a request', () => {
  it('leaves the prepaid part, or nothing when the part does not fit', () => {
    const total = { ...NONE, inputTokens: 100n, outputTokens: 40n, requests: 1n };
    expect(withoutPart(total, { ...NONE, outputTokens: 15n })).toEqual({
      ...total,
      outputTokens: 25n,
    });
    expect(withoutPart(total, total)).toEqual(NONE);
    expect(withoutPart(total, { ...NONE, outputTokens: 41n })).toBeNull();
  });

  it('is rounded half up once over all dimensions', () => {
    // One token of each: 600 + 2,200 nUSD.
    expect(meteredCost({ ...NONE, inputTokens: 1n, outputTokens: 1n }, RATE)).toBe(2_800n);
    const half = { ...RATE, input: 500_000n, output: 0n };
    expect(meteredCost({ ...NONE, inputTokens: 1n }, half)).toBe(1n);
    expect(meteredCost({ ...NONE, inputTokens: 1n }, { ...half, input: 499_999n })).toBe(0n);
  });

  it('has no cost when a used dimension has no price', () => {
    expect(meteredCost({ ...NONE, images: 1n }, RATE)).toBeNull();
  });
});

describe('worst case before dispatch', () => {
  const estimate = { requests: 1, inputTokens: 1_000, maxOutputTokens: 2_000 };

  it('takes all input at the dearest input-side rate and rounds up', () => {
    expect(worstCaseOverflowCost(estimate, RATE)).toBe(600_000n + 4_400_000n);
    const writes = { ...RATE, cacheWrite: 750_000_000n };
    expect(worstCaseOverflowCost(estimate, writes)).toBe(750_000n + 4_400_000n);
    const one = { requests: 1, inputTokens: 1, maxOutputTokens: 0 };
    expect(worstCaseOverflowCost(one, { ...RATE, input: 1n, cachedInput: 0n })).toBe(1n);
  });

  it('is never below the cost of any usage inside the estimate', () => {
    const bound = worstCaseOverflowCost(estimate, RATE)!;
    for (const cached of [0n, 333n, 1_000n])
      for (const output of [0n, 1n, 1_999n, 2_000n]) {
        const used = {
          ...NONE,
          inputTokens: 1_000n - cached,
          cachedInputTokens: cached,
          outputTokens: output,
          requests: 1n,
        };
        expect(meteredCost(used, RATE)! <= bound).toBe(true);
      }
  });

  it('has no bound without a price', () => {
    expect(worstCaseOverflowCost({ ...estimate, images: 1 }, RATE)).toBeNull();
  });
});

it('values what is left of a term at the planning rate, never above its cost', () => {
  // $120, 100M tokens, 60 % expected: $2.00 per 1M.
  const term = { landedCost: 120n * USD, allowance: 100_000_000n, targetUtilizationBps: 6_000 };
  expect(prepaidRemainingValue(term, 10_000_000n)).toBe(20n * USD);
  expect(prepaidRemainingValue(term, 60_000_000n)).toBe(120n * USD);
  expect(prepaidRemainingValue(term, 100_000_000n)).toBe(120n * USD);
  expect(prepaidRemainingValue(term, 0n)).toBe(0n);
});

it('A8: $120 term, $230 attributed net revenue, nothing else', () => {
  expect(
    accountResult({
      attributedNetRevenue: 230n * USD,
      recognizedExpense: 120n * USD,
      incrementalExpense: 0n,
      landedCost: 120n * USD,
    }),
  ).toEqual({ grossProfit: 110n * USD, grossMarginBps: 4_783n, returnOnCostBps: 9_167n });
});

describe('balances of sellers', () => {
  it('reads decimals only', () => {
    for (const amount of ['0', '110.00', '-0.5', '49.58894', '123456789012345678901234567890'])
      expect(isBalanceAmount(amount), amount).toBe(true);
    for (const amount of ['', '1e3', '.5', '1.', '1,000', 'NaN', '+1', ' 1', '1\n'])
      expect(isBalanceAmount(amount), amount).toBe(false);
  });

  it('moves exactly where a float would not', () => {
    // 0.3 - 0.1 is 0.19999999999999998 as a float.
    expect(balanceMovement(['0.30', '0.10'])).toEqual({
      opening: '0.3',
      closing: '0.1',
      decrease: '0.2',
      increase: '0',
    });
    expect(balanceMovement(['90071992547409931.000000000000000001', '0'])?.decrease).toBe(
      '90071992547409931.000000000000000001',
    );
  });

  it('keeps falls and rises apart, below zero too', () => {
    expect(balanceMovement(['10', '4', '54', '-1.5'])).toEqual({
      opening: '10',
      closing: '-1.5',
      decrease: '61.5',
      increase: '50',
    });
    expect(balanceMovement(['10'])).toBeNull();
    expect(balanceMovement([])).toBeNull();
  });

  it('turns only USD into nano-USD, half up', () => {
    expect(usdBalanceToNano('49.58894')).toBe(49_588_940_000n);
    expect(usdBalanceToNano('0.0000000005')).toBe(1n);
  });
});
