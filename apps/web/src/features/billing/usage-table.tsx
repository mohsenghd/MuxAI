'use client';

import type { UsageRecordDto } from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger, Ltr, Money, formatPercent } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { DataTable } from '@/components/data-table';
import { Reference } from '@/components/reference';
import { useUiLocale } from '@/lib/locale';

const tone = { completed: 'success', partial: 'warning', failed: 'danger' } as const;

export function UsageTable({ rows }: { rows: UsageRecordDto[] }) {
  const t = useTranslations('billing.usage');
  const holds = useTranslations('billing.holds');
  const locale = useUiLocale();
  return (
    <DataTable
      testId="usage-table"
      label={t('title')}
      rows={rows}
      rowKey={(row) => row.id}
      empty={t('empty')}
      columns={[
        {
          header: t('model'),
          cell: (row) => (
            <>
              <Ltr className="break-all">{row.modelId}</Ltr>
              <span className="block text-xs text-fg-muted">{formatDateTime(row.createdAt, locale)}</span>
            </>
          ),
        },
        {
          header: t('tokens'),
          cell: (row) => (
            <span className="tabular-nums">
              <span className="block">
                {t('inputTokens')}: {formatInteger(row.inputTokens + row.cachedInputTokens, locale)}
              </span>
              {row.cachedInputTokens > 0 && (
                <span className="block text-xs text-fg-muted">
                  {t('cached', { count: formatInteger(row.cachedInputTokens, locale) })}
                </span>
              )}
              <span className="block">
                {t('outputTokens')}: {formatInteger(row.outputTokens, locale)}
              </span>
            </span>
          ),
        },
        {
          header: t('charged'),
          cell: (row) => (
            <>
              <Money value={row.charged} locale={locale} precision="cost" />
              {row.discountBps > 0 && (
                <span className="block text-xs text-success">{t('discount', { percent: formatPercent(row.discountBps, locale) })}</span>
              )}
            </>
          ),
        },
        {
          header: t('outcome'),
          cell: (row) => (
            <>
              <span className="flex flex-wrap gap-1">
                <Badge tone={tone[row.outcome]}>{t(`outcomes.${row.outcome}`)}</Badge>
                {row.usageSource !== 'provider' && <Badge>{t(`sources.${row.usageSource}`)}</Badge>}
                {row.reviewed && <Badge>{holds('reviewed')}</Badge>}
              </span>
              {row.hold && (
                <details className="mt-1 whitespace-normal" data-testid="usage-hold">
                  <summary>
                    <Badge tone="warning">{holds('held')}</Badge>{' '}
                    <Money value={row.hold.amount} locale={locale} precision="cost" />
                  </summary>
                  <p className="mt-1 max-w-64 text-xs text-fg-muted">{holds(`reasons.${row.hold.reason}`)}</p>
                </details>
              )}
            </>
          ),
        },
        { header: t('requestId'), cell: (row) => <Reference value={row.requestId} /> },
      ]}
    />
  );
}
