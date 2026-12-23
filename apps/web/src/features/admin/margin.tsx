'use client';

import { formatInteger, formatPercent } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';

/**
 * A margin, or why there is none. While a supplier cost is unknown no number is shown: the profit
 * beside it is only an upper bound.
 */
export function Margin({ bps, pending }: { bps: number | null; pending: number }) {
  const t = useTranslations('admin.reports');
  const locale = useUiLocale();
  if (pending > 0) return <span className="text-warning">{t('incomplete')}</span>;
  return bps === null ? <>{t('noRevenue')}</> : <bdi>{formatPercent(bps, locale)}</bdi>;
}

export function PendingCost({ count }: { count: number }) {
  const t = useTranslations('admin.reports.metrics');
  const locale = useUiLocale();
  return (
    <span className={`block text-xs ${count > 0 ? 'text-warning' : 'text-fg-muted'}`}>
      {t('pendingCostRecords')}: {formatInteger(count, locale)}
    </span>
  );
}
