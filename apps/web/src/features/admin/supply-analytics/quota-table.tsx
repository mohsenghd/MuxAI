'use client';

import type { QuotaWindowDto } from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { Fragment, type ReactNode } from 'react';
import { DataTable, type Column } from '@/components/data-table';
import { useUiLocale } from '@/lib/locale';
import { useValueLabel } from '../supply/shared.tsx';
import { isEstimated, SourceMark, Unknown } from './marks.tsx';

/** Whose figure the last synchronization was; `usageSource` is about what was consumed since. */
const SYNCED_BY = {
  SUPPLIER_REPORTED: 'syncedSupplier',
  MANUALLY_CONFIRMED: 'syncedManual',
  UNSTATED: 'synced',
} as const;

/** One row per quota window: what is used, held and left, and how sure the figure is. */
export function QuotaTable({
  windows,
  owner,
  cards = false,
}: {
  windows: QuotaWindowDto[];
  owner: (window: QuotaWindowDto) => ReactNode;
  /** One card per window at every width, for narrow containers such as the drawer. */
  cards?: boolean;
}) {
  const t = useTranslations('supply-analytics.quota');
  const label = useValueLabel();
  const tv = useTranslations('supply.values');
  const tq = useTranslations('supply.quota');
  const locale = useUiLocale();
  /** A stored label is free text; identifiers and enum values inside it are put into words. */
  const readable = (text: string): string => {
    const demo = /^Synthetic demo: (.+)$/.exec(text)?.[1];
    if (demo) return t('demoLabel', { name: readable(demo) });
    return text.replace(/\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b|\b[A-Z]{3,}\b/g, (word) => {
      if (t.has(`keys.${word}`)) return t(`keys.${word}`);
      if (tv.has(word)) return tv(word);
      return word.includes('_') ? word.replaceAll('_', ' ').toLowerCase() : word;
    });
  };
  const amount = (w: QuotaWindowDto, value: string) => (
    <bdi className="tabular-nums">
      {isEstimated(w.usageSource, w.confidence) && '≈ '}
      {formatInteger(value, locale)}
    </bdi>
  );
  const size = (w: QuotaWindowDto) => {
    if (w.calendarUnit) return t(`calendar.${w.calendarUnit}`);
    if (w.windowSeconds === null) return '';
    const s = w.windowSeconds;
    const [unit, length] = s % 86_400 === 0 ? (['day', s / 86_400] as const) : s % 3600 === 0 ? (['hour', s / 3600] as const) : s % 60 === 0 ? (['minute', s / 60] as const) : (['second', s] as const);
    return new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US', { style: 'unit', unit, unitDisplay: 'long' }).format(length);
  };
  const columns: Column<QuotaWindowDto>[] = [
        { header: t('owner'), cell: owner },
        {
          header: t('window'),
          cell: (w) => (
            <span>
              {[label(w.unit), t(`kinds.${w.windowKind}`), size(w)].filter(Boolean).join(' · ')}
              {w.label && <bdi className="block text-xs text-fg-muted whitespace-normal! [overflow-wrap:anywhere]">{readable(w.label)}</bdi>}
              <span className="block text-xs text-fg-muted">
                {/* A bundle has no next reset: nothing is missing, it simply never renews. */}
                {w.renews === false ? (
                  tq('bundle')
                ) : (
                  <>
                    {t('reset')}: {w.nextResetAt ? formatDateTime(w.nextResetAt, locale) : <Unknown />}
                  </>
                )}
              </span>
            </span>
          ),
        },
        { header: t('consumed'), cell: (w) => amount(w, w.consumed) },
        { header: t('reserved'), cell: (w) => amount(w, w.reserved) },
        { header: t('remaining'), cell: (w) => amount(w, w.available) },
        {
          header: t('allowance'),
          cell: (w) => (
            <span>
              <bdi className="tabular-nums">{formatInteger(w.allowance, locale)}</bdi>
              {w.usableAllowance !== w.allowance && (
                <span className="block text-xs text-fg-muted">{t('usable', { amount: formatInteger(w.usableAllowance, locale) })}</span>
              )}
            </span>
          ),
        },
        {
          header: t('source'),
          cell: (w) => (
            <span className="grid justify-items-start gap-1">
              <SourceMark source={w.usageSource} confidence={w.confidence} />
              <span className="text-xs text-fg-muted">{w.lastSyncAt
                  ? t(SYNCED_BY[w.lastSyncSource ?? 'UNSTATED'], { time: formatDateTime(w.lastSyncAt, locale) })
                  : t('neverSynced')}</span>
              {w.stale && <Badge tone="warning">{t('stale')}</Badge>}
              {w.exhaustedUntil && <Badge tone="danger">{t('exhausted', { time: formatDateTime(w.exhaustedUntil, locale) })}</Badge>}
            </span>
          ),
        },
  ];
  if (cards && windows.length > 0) {
    return (
      <ul className="grid grid-cols-1 gap-3" aria-label={t('title')} data-testid="quota-cards">
        {windows.map((w) => (
          <li key={w.definitionId} className="rounded-lg border border-border p-3">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              {columns.map((column) => (
                <Fragment key={column.header}>
                  <dt className="text-fg-muted">{column.header}</dt>
                  <dd className="min-w-0 break-words">{column.cell(w)}</dd>
                </Fragment>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <DataTable<QuotaWindowDto>
      label={t('title')}
      testId="quota-table"
      rows={windows}
      rowKey={(w) => w.definitionId}
      empty={t('empty')}
      emptyBody={t('emptyBody')}
      columns={columns}
    />
  );
}
