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

describe('signed amounts beside a Persian unit', () => {
  // The number is isolated, so the unit keeps its place whatever the sign.
  const fa = (number: string, unit = 'دلار') => `\u2066${number}\u2069 ${unit}`;
  const cases = [
    ['-0.280000000', {}, '-$0.28', fa('\u2212۰٫۲۸')],
    ['0.080000000', { signed: true }, '+$0.08', fa('+۰٫۰۸')],
    ['-1234.500000000', { signed: true }, '-$1,234.50', fa('\u2212۱٬۲۳۴٫۵۰')],
    ['0.000000000', { signed: true }, '$0.00', '۰٫۰۰ دلار'],
    ['12.340000000', {}, '$12.34', '۱۲٫۳۴ دلار'],
    ['-0.000000001', { precision: 'cost' }, '< -$0.000001', `کمتر از ${fa('\u2212۰٫۰۰۰۰۰۱')}`],
    ['0.000000001', { precision: 'cost', signed: true }, '< +$0.000001', `کمتر از ${fa('+۰٫۰۰۰۰۰۱')}`],
    ['0.000000001', { precision: 'cost' }, '< $0.000001', 'کمتر از ۰٫۰۰۰۰۰۱ دلار'],
  ] as const;

  it('isolates a signed number in Persian and leaves English untouched', () => {
    for (const [value, options, en, persian] of cases) {
      expect(formatUsd(value, 'en', options)).toBe(en);
      expect(formatUsd(value, 'fa', options)).toBe(persian);
    }
  });

  it('leaves no left-to-right mark, which would set the direction of a <bdi>', () => {
    for (const [value, options] of cases) expect(formatUsd(value, 'fa', options)).not.toContain('\u200e');
  });

  it('does the same for TOMAN', () => {
    expect(formatToman('-5000', 'fa')).toBe(fa('\u2212۵٬۰۰۰', 'تومان'));
    expect(formatToman('-5000', 'en')).toBe('-5,000 TOMAN');
    expect(formatToman('5000', 'fa')).toBe('۵٬۰۰۰ تومان');
  });
});
