import { describe, expect, it } from 'vitest';
import {
  bpsToPercent,
  formatDate,
  formatToman,
  formatUsd,
  isDark,
  readTheme,
  moneyToNano,
  nanoToMoneyString,
  normalizeDigits,
  usdToToman,
} from '../src/index.ts';

describe('money formatting', () => {
  it('never overstates a balance', () => {
    expect(formatUsd('9.999999999', 'en')).toBe('$9.99');
    expect(formatUsd('10.000000000', 'en')).toBe('$10.00');
    // Under a cent, what is left is shown instead of reading as zero.
    expect(formatUsd('0.002637900', 'en')).toBe('$0.002637');
  });

  it('shows up to six digits for request costs and marks smaller amounts', () => {
    expect(formatUsd('0.000123000', 'en', { precision: 'cost' })).toBe('$0.000123');
    expect(formatUsd('0.000000001', 'en', { precision: 'cost' })).toBe('< $0.000001');
    expect(formatUsd('0.000000000', 'en', { precision: 'cost' })).toBe('$0.00');
  });

  it('is exact beyond Number.MAX_SAFE_INTEGER', () => {
    expect(formatUsd('9007199254740993.010000000', 'en')).toBe('$9,007,199,254,740,993.01');
    expect(nanoToMoneyString(moneyToNano('-9007199254740993.000000001'))).toBe('-9007199254740993.000000001');
  });

  it('labels Persian amounts in dollars and TOMAN, never IRR', () => {
    expect(formatUsd('10.000000000', 'fa')).toBe('۱۰٫۰۰ دلار');
    expect(formatToman('3000000', 'fa')).toBe('۳٬۰۰۰٬۰۰۰ تومان');
    expect(formatToman('3000000', 'en')).toBe('3,000,000 TOMAN');
  });

  it('converts to TOMAN with BigInt arithmetic', () => {
    expect(usdToToman('10.000000000', '300000')).toBe(3_000_000n);
  });

  it('rejects anything that is not a nine-digit money string', () => {
    expect(() => moneyToNano('10')).toThrow();
  });
});

describe('input and dates', () => {
  it('normalizes Persian and Arabic digits with separators', () => {
    expect(normalizeDigits('۳٬۰۰۰,۰۰۰')).toBe('3000000');
    expect(normalizeDigits('٢٥٫٥')).toBe('25.5');
  });

  it('formats tax basis points', () => {
    expect(bpsToPercent(900)).toBe('9');
    expect(bpsToPercent(925)).toBe('9.25');
  });

  it('uses the Persian calendar for fa and Gregorian for en', () => {
    const iso = '2026-12-23T08:00:00Z';
    expect(formatDate(iso, 'fa')).toContain('۱۴۰۵');
    expect(formatDate(iso, 'en')).toBe('Dec 23, 2026');
  });
});

describe('theme', () => {
  it('reads the saved choice and follows the system only when asked to', () => {
    expect(readTheme('')).toBe('system');
    expect(readTheme('NEXT_LOCALE=fa; muxai_theme=dark')).toBe('dark');
    expect(readTheme('muxai_theme=other')).toBe('system');
    expect(isDark('system', true)).toBe(true);
    expect(isDark('light', true)).toBe(false);
  });
});
