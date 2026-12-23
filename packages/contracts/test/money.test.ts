import { describe, expect, it } from 'vitest';
import { formatNanoUsd, parseNanoUsd, usdDecimalToNano, moneyStringSchema, GatewayError } from '../src/index.ts';

describe('money wire format', () => {
  it('formats nano-USD with exactly nine fraction digits', () => {
    expect(formatNanoUsd(10_000_000_000n)).toBe('10.000000000');
    expect(formatNanoUsd(1_050n)).toBe('0.000001050');
    expect(formatNanoUsd(-1n)).toBe('-0.000000001');
    expect(formatNanoUsd(0n)).toBe('0.000000000');
  });
  it('round-trips', () => {
    for (const v of [0n, 1n, 999_999_999n, 1_000_000_000n, 123_456_789_012_345_678_901n, -8_750_000_000n]) {
      expect(parseNanoUsd(formatNanoUsd(v))).toBe(v);
    }
  });
  it('rejects JSON numbers and malformed strings', () => {
    expect(() => parseNanoUsd('10')).toThrow();
    expect(() => parseNanoUsd('10.5')).toThrow();
    expect(moneyStringSchema.safeParse(10).success).toBe(false);
    expect(moneyStringSchema.safeParse('10.000000000').success).toBe(true);
  });
  it('parses human USD decimals without rounding', () => {
    expect(usdDecimalToNano('10')).toBe(10_000_000_000n);
    expect(usdDecimalToNano('0.5')).toBe(500_000_000n);
    expect(usdDecimalToNano('0.000000001')).toBe(1n);
    expect(() => usdDecimalToNano('0.0000000001')).toThrow();
  });
  it('maps gateway error codes to HTTP status', () => {
    expect(new GatewayError('insufficient_credit', 'x').httpStatus).toBe(402);
    expect(new GatewayError('limit_exceeded', 'x').httpStatus).toBe(429);
  });
});

describe('usdAmountInputSchema', () => {
  it('reads typed amounts as the same integer and answers in the wire form', async () => {
    const { usdAmountInputSchema, positiveUsdAmountInputSchema, parseNanoUsd } = await import('../src/index.ts');
    expect(usdAmountInputSchema.parse('2')).toBe('2.000000000');
    expect(usdAmountInputSchema.parse(' 2.5 ')).toBe('2.500000000');
    expect(parseNanoUsd(usdAmountInputSchema.parse('2.500000000'))).toBe(2_500_000_000n);
    expect(usdAmountInputSchema.parse('0.000000001')).toBe('0.000000001');
    expect(usdAmountInputSchema.parse('10000000')).toBe('10000000.000000000');
    for (const bad of ['2.0000000001', '1e3', '-2', '+2', '.5', '2.', '2,5', '', '10000000.000000001', 2, 2.5, null]) {
      expect(usdAmountInputSchema.safeParse(bad).success).toBe(false);
    }
    expect(positiveUsdAmountInputSchema.safeParse('0').success).toBe(false);
    expect(positiveUsdAmountInputSchema.parse('0.000000001')).toBe('0.000000001');
  });
});
