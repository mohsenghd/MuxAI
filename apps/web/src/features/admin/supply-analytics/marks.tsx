'use client';

import type { GrossProfitBasis, SupplyCapacityComparisonDto, SupplyProfitBasis, UsageConfidence, UsageSource } from '@muxai/contracts';
import { Badge, Button, cn, formatDateTime, formatInteger, formatPercent, formatUsd, Input, Ltr, type UiLocale } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { useUiLocale } from '@/lib/locale';
import { useValueLabel } from '../supply/shared.tsx';
import { intervalOf, RANGES, type Interval, type RangeKey } from './ranges.ts';

/** A figure the server does not know. Never drawn as zero. */
export function Unknown({ reason }: { reason?: string }) {
  const t = useTranslations('supply-analytics.common');
  return (
    <span className="text-fg-muted" data-testid="unknown">
      {t('unknown')}
      {reason && <span className="block text-xs">{reason}</span>}
    </span>
  );
}

export function Amount({ value, reason }: { value: string | null; reason?: string }) {
  const locale = useUiLocale();
  if (value === null) return <Unknown reason={reason} />;
  return (
    <bdi className="tabular-nums" title={`${value} USD`}>
      {/* Under one dollar, up to six decimals: unit economics are often fractions of a cent. */}
      {formatUsd(value, locale, { precision: /^-?0\./.test(value) ? 'cost' : 'balance' })}
    </bdi>
  );
}

export function Percent({ bps, reason }: { bps: number | null; reason?: string }) {
  const locale: UiLocale = useUiLocale();
  return bps === null ? <Unknown reason={reason} /> : <bdi className="tabular-nums">{formatPercent(bps, locale)}</bdi>;
}

const GLYPHS: Record<UsageSource, string> = {
  SUPPLIER_REPORTED: '◆',
  MANUALLY_CONFIRMED: '✓',
  MEASURED: '●',
  ESTIMATED: '≈',
};

export const isEstimated = (source: UsageSource, confidence: UsageConfidence) => source === 'ESTIMATED' || confidence === 'LOW';

/** Where a figure comes from: a distinct mark, a border style and the words, not colour alone. */
export function SourceMark({ source, confidence }: { source: UsageSource; confidence: UsageConfidence }) {
  const label = useValueLabel();
  const estimate = isEstimated(source, confidence);
  return (
    <span
      data-testid="source-mark"
      data-estimate={estimate}
      className={cn('inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs', estimate ? 'border-dashed border-fg' : 'border-border-strong')}
    >
      <span aria-hidden="true">{estimate ? '≈' : GLYPHS[source]}</span>
      {`${label(source)} · ${label(`confidence_${confidence}`)}`}
    </span>
  );
}

export function SyntheticBadge() {
  const t = useTranslations('supply-analytics.common');
  return <Badge tone="warning">{t('synthetic')}</Badge>;
}

export function SyntheticNotice({ show }: { show: boolean }) {
  const t = useTranslations('supply-analytics.common');
  if (!show) return null;
  return <p className="rounded-md border border-dashed border-border-strong px-3 py-2 text-sm">{t('syntheticNotice')}</p>;
}

export type ProfitBasisValue = SupplyProfitBasis | GrossProfitBasis | 'CONTRIBUTION_BEFORE_FIXED_CAPACITY_COST';

/** States what a profit has deducted, as the server says. */
export function ProfitBasis({ basis, pending = 0 }: { basis: ProfitBasisValue; pending?: number }) {
  const t = useTranslations('supply-analytics.common');
  return (
    <span className="block text-xs text-fg-muted" data-testid="profit-basis">
      {t(`basis.${basis}`)}
      {pending > 0 && <span className="block">{t('upperBound')}</span>}
    </span>
  );
}

/** Fixed cost is recognized per whole day, so a young term shows zero although money was paid for it. */
export function NotYetRecognized({ recognized, paid }: { recognized: string; paid: string | null }) {
  const t = useTranslations('supply-analytics.common');
  const isZero = (value: string) => /^0(\.0+)?$/.test(value);
  if (paid === null || isZero(paid) || !isZero(recognized)) return null;
  return <span className="block text-xs font-normal text-fg-muted">{t('notYetRecognized')}</span>;
}

/** Attempts whose usage nobody counted, next to the figure they affect. */
export function UnknownAttempts({ count }: { count: number | string }) {
  const t = useTranslations('supply-analytics.common');
  const locale = useUiLocale();
  return <span className="block text-xs text-fg-muted">{t('unknownAttempts', { count: formatInteger(count, locale) })}</span>;
}

const DIFFERENCES = ['unrecordedAttempts', 'unrecordedTokens', 'upperBoundAttempts', 'parkedHolds', 'operatorCorrections', 'acrossRangeEdge'] as const;

/** Where billing and the capacity engine legitimately count differently. Information, not a fault. */
export function CapacityDifferences({ comparison }: { comparison: SupplyCapacityComparisonDto | undefined }) {
  const t = useTranslations('supply-analytics.differences');
  const locale = useUiLocale();
  // `unrecordedTokens` is a whole-number string: compared as text, never through a float.
  const present = DIFFERENCES.filter((key) => comparison !== undefined && String(comparison[key]) !== '0');
  if (!comparison || present.length === 0) return null;
  return (
    <section className="rounded-md border border-border px-3 py-2 text-sm" data-testid="capacity-differences">
      <h3 className="font-medium">{t('title')}</h3>
      <ul className="mt-1 grid gap-1 text-fg-muted">
        {present.map((key) => (
          <li key={key}>{t(key, { count: formatInteger(comparison[key], locale) })}</li>
        ))}
      </ul>
    </section>
  );
}

/** Forecasts and planning figures sit apart from results, in a dashed box with a label. */
export function EstimateBox({ title, badge, children }: { title: string; badge: string; children: ReactNode }) {
  return (
    <section className="grid grid-cols-1 gap-3 rounded-lg border-2 border-dashed border-border-strong p-4" data-testid="estimate-box">
      <h3 className="flex flex-wrap items-center gap-2 font-medium">
        {title} <Badge tone="neutral">{`≈ ${badge}`}</Badge>
      </h3>
      {children}
    </section>
  );
}

export function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-surface p-3">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-1 text-lg font-semibold break-words">{children}</dd>
    </div>
  );
}

export const Stats = ({ children }: { children: ReactNode }) => <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">{children}</dl>;

export function useRange(initial: RangeKey) {
  const [state, setState] = useState(() => ({ range: initial, custom: { from: '', to: '' }, interval: intervalOf(initial, new Date()) }));
  return {
    ...state,
    pick: (range: RangeKey) => setState((s) => ({ ...s, range, interval: intervalOf(range, new Date(), s.custom) })),
    setCustom: (patch: Partial<{ from: string; to: string }>) =>
      setState((s) => {
        const custom = { ...s.custom, ...patch };
        return { ...s, custom, interval: intervalOf(s.range, new Date(), custom) };
      }),
  };
}

export function RangePicker({ state }: { state: ReturnType<typeof useRange> }) {
  const t = useTranslations('supply-analytics.range');
  const locale = useUiLocale();
  const interval: Interval | null = state.interval;
  return (
    <div className="grid grid-cols-1 gap-2">
      <div role="group" aria-label={t('label')} className="flex flex-wrap gap-2">
        {RANGES.map((range) => (
          <Button key={range} size="sm" variant={state.range === range ? 'primary' : 'secondary'} aria-pressed={state.range === range} onClick={() => state.pick(range)}>
            {t(`options.${range}`)}
          </Button>
        ))}
      </div>
      {state.range === 'custom' && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:max-w-xl">
          {(['from', 'to'] as const).map((side) => (
            <label key={side} className="grid gap-1 text-sm">
              {t(side)}
              <Input type="datetime-local" value={state.custom[side]} onChange={(e) => state.setCustom({ [side]: e.target.value })} />
            </label>
          ))}
        </div>
      )}
      <p className="text-xs text-fg-muted">
        {interval
          ? t('shown', { from: formatDateTime(interval.from, locale), to: interval.to ? formatDateTime(interval.to, locale) : t('now') })
          : t('invalid')}
      </p>
    </div>
  );
}

/** Horizontal bars with the value written beside each, so the list is its own text alternative. */
export function BarList({ label, items }: { label: string; items: { key: string; name: ReactNode; share: number; value: string }[] }) {
  return (
    <ul aria-label={label} className="grid grid-cols-1 gap-2" data-testid="bar-list">
      {items.map((item) => (
        <li key={item.key} className="grid gap-1 text-sm">
          <span className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="min-w-0 break-words">{item.name}</span>
            <Ltr className="tabular-nums">{item.value}</Ltr>
          </span>
          <span aria-hidden="true" className="block h-2 overflow-hidden rounded-e bg-surface-muted">
            <span className="block h-full rounded-e bg-accent" style={{ width: `${item.share / 100}%` }} />
          </span>
        </li>
      ))}
    </ul>
  );
}

export function Unavailable({ title, body }: { title: string; body: string }) {
  const t = useTranslations('supply-analytics.common');
  return (
    <section className="rounded-lg border border-dashed border-border-strong p-4" data-testid="unavailable">
      <h3 className="font-medium">{title}</h3>
      <p className="text-sm font-medium">{t('notAvailable')}</p>
      <p className="text-sm text-fg-muted">{body}</p>
    </section>
  );
}
