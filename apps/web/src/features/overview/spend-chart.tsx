'use client';

import type { BillingOverviewDto } from '@muxai/contracts';
import { formatDay, formatInteger, formatUsd, moneyToNano, nanoToMoneyString } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useUiLocale } from '@/lib/locale';

const SCALE = 10_000n;

export function SpendChart({ days, caption }: { days: BillingOverviewDto['dailySpend']; caption?: string }) {
  const t = useTranslations('overview');
  const locale = useUiLocale();
  const rtl = locale === 'fa';

  // Chart geometry uses an integer ratio of the largest day (BigInt), so no money value
  // ever becomes a floating-point number. Labels are formatted from the exact amounts.
  const amounts = days.map((d) => moneyToNano(d.amount));
  const max = amounts.reduce((a, b) => (b > a ? b : a), 0n) || 1n;
  const data = days.map((d, i) => ({ ...d, ratio: amounts[i]! > 0n ? Number((amounts[i]! * SCALE) / max) : 0 }));
  const axisLabel = (ratio: number) =>
    formatUsd(nanoToMoneyString((max * BigInt(Math.round(ratio))) / SCALE), locale, { precision: 'cost' });

  return (
    <>
      <div aria-hidden="true" dir="ltr" className="h-56 w-full">
        <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 300, height: 224 }}>
          <BarChart data={data} margin={{ top: 8, right: 4, left: 4, bottom: 0 }} accessibilityLayer={false}>
            <CartesianGrid vertical={false} stroke="var(--mx-border)" />
            <XAxis
              dataKey="date"
              reversed={rtl}
              tickFormatter={(day: string) => formatDay(day, locale)}
              tick={{ fontSize: 11, fill: 'var(--mx-fg-muted)' }}
              tickLine={false}
              axisLine={{ stroke: 'var(--mx-border)' }}
              minTickGap={24}
            />
            <YAxis
              orientation={rtl ? 'right' : 'left'}
              domain={[0, Number(SCALE)]}
              ticks={[0, 5000, 10000]}
              tickFormatter={axisLabel}
              tick={{ fontSize: 11, fill: 'var(--mx-fg-muted)' }}
              tickLine={false}
              axisLine={false}
              width={72}
            />
            <Tooltip
              cursor={{ fill: 'var(--mx-surface-muted)' }}
              content={({ active, payload }) => {
                const point = payload?.[0]?.payload as (typeof data)[number] | undefined;
                if (!active || !point) return null;
                return (
                  <div dir={rtl ? 'rtl' : 'ltr'} className="rounded-md border border-border bg-surface px-3 py-2 text-xs shadow-md">
                    <p className="font-medium">{formatDay(point.date, locale)}</p>
                    <p>{formatUsd(point.amount, locale, { precision: 'cost' })}</p>
                    <p className="text-fg-muted">{t('requestCount', { count: formatInteger(point.requests, locale) })}</p>
                  </div>
                );
              }}
            />
            <Bar dataKey="ratio" fill="var(--mx-accent)" radius={[2, 2, 0, 0]} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      {/* A table ignores the 1px height of sr-only and would lengthen the page; the wrapper clips it. */}
      <div className="sr-only">
        <table>
          <caption>{caption ?? t('dailySpend')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('day')}</th>
              <th scope="col">{t('amount')}</th>
              <th scope="col">{t('requests')}</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.date}>
                <th scope="row">{formatDay(d.date, locale)}</th>
                <td>{formatUsd(d.amount, locale, { precision: 'cost' })}</td>
                <td>{formatInteger(d.requests, locale)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
