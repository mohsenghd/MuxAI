'use client';

import { Field, formatCalendarDate, Input } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { useUiLocale } from '@/lib/locale';

const DAY_MS = 86_400_000;

/**
 * The selected UTC days as query parameters: `from` at 00:00 UTC, `to` as the exclusive start of
 * the following day, so the last selected day is included.
 */
export function rangeParams(range: { from: string; to: string }, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams(extra);
  if (range.from) params.set('from', `${range.from}T00:00:00.000Z`);
  if (range.to) params.set('to', new Date(Date.parse(`${range.to}T00:00:00.000Z`) + DAY_MS).toISOString());
  return params.toString();
}

export function useDateRange() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  return { from, to, setFrom, setTo };
}

/**
 * Two date inputs (the browser draws them in the Gregorian calendar) followed by the chosen range
 * written in the calendar of the language: Jalali in Persian, Gregorian in English.
 */
export function DateRange({ from, to, setFrom, setTo, open }: ReturnType<typeof useDateRange> & { open: string }) {
  const t = useTranslations('common.range');
  const locale = useUiLocale();
  const id = useId();
  const day = (value: string) => formatCalendarDate(value, locale);
  return (
    <>
      <Field id={`${id}-from`} label={t('from')}>
        <Input id={`${id}-from`} type="date" dir="ltr" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
      </Field>
      <Field id={`${id}-to`} label={t('to')}>
        <Input id={`${id}-to`} type="date" dir="ltr" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
      </Field>
      <p className="w-full text-xs text-fg-muted" aria-live="polite" data-testid="range-caption">
        {!from && !to
          ? open
          : from && to
            ? t('both', { from: day(from), to: day(to) })
            : from
              ? t('since', { from: day(from) })
              : t('until', { to: day(to) })}
      </p>
    </>
  );
}
