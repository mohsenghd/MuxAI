import { describe, expect, it } from 'vitest';
import {
  addMonths,
  nanoUsdToToman,
  recognizedRevenue,
  startOfUtcMonth,
  straightLineEarned,
  tomanToNanoUsd,
  usagePeriodAt,
} from '../src/index.ts';

const d = (iso: string) => new Date(iso);

describe('months', () => {
  it.each([
    ['2026-01-31T10:00:00Z', 1, '2026-02-28T10:00:00.000Z'],
    ['2028-01-31T10:00:00Z', 1, '2028-02-29T10:00:00.000Z'],
    ['2026-01-31T10:00:00Z', 2, '2026-03-31T10:00:00.000Z'],
    ['2026-11-15T00:00:00Z', 3, '2027-02-15T00:00:00.000Z'],
    ['2028-02-29T00:00:00Z', 12, '2029-02-28T00:00:00.000Z'],
    ['2026-05-05T05:05:05Z', 0, '2026-05-05T05:05:05.000Z'],
  ])('%s + %i', (from, months, to) => {
    expect(addMonths(d(from), months).toISOString()).toBe(to);
  });

  it('starts of months are UTC', () => {
    expect(startOfUtcMonth(d('2026-12-31T23:59:59Z')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });
});

describe('usage periods', () => {
  it('tile a year without gaps, anchored on the start', () => {
    const anchor = d('2026-01-31T10:00:00Z');
    let at = anchor;
    for (let i = 0; i < 12; i += 1) {
      const period = usagePeriodAt(anchor, at);
      expect(period.start).toEqual(at);
      expect(period.end).toEqual(addMonths(anchor, i + 1));
      expect(usagePeriodAt(anchor, new Date(period.end.getTime() - 1))).toEqual(period);
      at = period.end;
    }
    expect(at).toEqual(addMonths(anchor, 12));
  });

  it('rejects a moment before the anchor', () => {
    expect(() => usagePeriodAt(d('2026-02-01T00:00:00Z'), d('2026-01-31T00:00:00Z'))).toThrow(
      RangeError,
    );
  });
});

describe('revenue recognition', () => {
  const term = {
    amount: 100n,
    startsAt: d('2026-01-01T00:00:00Z'),
    endsAt: d('2026-01-11T00:00:00Z'),
    cancelledAt: null,
    refunds: [],
  };
  it('is straight-line, zero before and complete after', () => {
    expect(recognizedRevenue(term, d('2025-12-31T00:00:00Z'))).toBe(0n);
    expect(recognizedRevenue(term, d('2026-01-04T12:00:00Z'))).toBe(35n);
    expect(recognizedRevenue(term, d('2026-01-11T00:00:00Z'))).toBe(100n);
    expect(recognizedRevenue(term, d('2027-01-01T00:00:00Z'))).toBe(100n);
  });
  it('after cancellation recognizes everything that was not refunded', () => {
    const cancelledAt = d('2026-01-06T00:00:00Z');
    const cancelled = {
      ...term,
      cancelledAt,
      refunds: [{ amount: 50n, at: d('2026-01-07T00:00:00Z') }],
    };
    expect(straightLineEarned(term, cancelledAt)).toBe(50n);
    expect(recognizedRevenue(cancelled, d('2026-01-05T00:00:00Z'))).toBe(40n);
    expect(recognizedRevenue(cancelled, d('2026-01-06T12:00:00Z'))).toBe(100n);
    expect(recognizedRevenue(cancelled, d('2026-02-01T00:00:00Z'))).toBe(50n);
  });
});

describe('USD price to TOMAN', () => {
  it('rounds up and always covers the price', () => {
    expect(nanoUsdToToman(20_000_000_000n, 300_000n)).toBe(6_000_000n);
    expect(nanoUsdToToman(1n, 300_000n)).toBe(1n);
    for (const price of [1n, 3_333n, 3_334n, 999_999_999n]) {
      expect(tomanToNanoUsd(nanoUsdToToman(price, 300_000n), 300_000n) >= price).toBe(true);
    }
  });
});
