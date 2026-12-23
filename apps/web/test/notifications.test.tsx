// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import enNotifications from '../messages/en/notifications.json';
import faNotifications from '../messages/fa/notifications.json';
import { useNotificationText } from '../src/features/notifications/notification-text.ts';

const sentence = (locale: 'en' | 'fa', kind: string, params: Record<string, string | number>) => {
  const messages = { notifications: locale === 'en' ? enNotifications : faNotifications };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {children}
    </NextIntlClientProvider>
  );
  return renderHook(useNotificationText, { wrapper }).result.current({ kind, params });
};

const allowance = {
  thresholdPercent: 70,
  totalUsd: '10.000000000',
  usedUsd: '7.000000000',
  remainingUsd: '3.000000000',
  resetAt: '2027-01-15T12:00:00.000Z',
};

describe('notification sentences', () => {
  it('formats the allowance alert with the calendar and digits of the locale', () => {
    const en = sentence('en', 'allowance.threshold', allowance);
    expect(en).toContain('70%');
    expect(en).toContain('2027');
    const fa = sentence('fa', 'allowance.threshold', allowance);
    expect(fa).toContain('۷۰');
    expect(fa).toContain('۱۴۰۵');
    expect(fa).not.toContain('2027');
  });

  it('names the provider in the three operator alerts', () => {
    for (const kind of ['provider.low_balance', 'provider.unhealthy', 'provider.recovered'])
      for (const locale of ['en', 'fa'] as const) expect(sentence(locale, kind, { providerName: 'Acme' })).toContain('Acme');
  });
});

describe('held work waiting for an operator', () => {
  const oldestSince = '2027-01-15T12:00:00.000Z';

  it('counts in the singular and the plural and dates the oldest', () => {
    expect(sentence('en', 'holds.customer_waiting', { count: 1, oldestSince })).toMatch(/^1 held customer request waits .*2027/);
    expect(sentence('en', 'holds.customer_waiting', { count: 3, oldestSince })).toContain('3 held customer requests wait ');
    expect(sentence('en', 'holds.capacity_waiting', { count: 1, oldestSince })).toContain('1 supplier capacity reservation waits');
    expect(sentence('en', 'holds.capacity_waiting', { count: 2, oldestSince })).toContain('2 supplier capacity reservations wait ');
  });

  it('uses Persian digits and calendar', () => {
    for (const kind of ['holds.customer_waiting', 'holds.capacity_waiting']) {
      const fa = sentence('fa', kind, { count: 3, oldestSince });
      expect(fa).toContain('۳');
      expect(fa).toContain('۱۴۰۵');
    }
  });

  it('falls back to the generic sentence without a count', () => {
    expect(sentence('en', 'holds.customer_waiting', { oldestSince })).toContain('holds.customer_waiting');
  });
});
