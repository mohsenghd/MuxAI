'use client';

import type { ExportKind } from '@muxai/contracts';
import { buttonVariants } from '@muxai/ui';
import { Download } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { DateRange, rangeParams, useDateRange } from '@/components/date-range';
import { API_URL } from '@/lib/api/client';

/** A CSV the server builds; the browser sends its session cookie with the request. */
export function CsvLink({ path, query, testId, label }: { path: string; query: string; testId: string; label?: string }) {
  const t = useTranslations('billing');
  return (
    <a
      className={buttonVariants({ variant: 'secondary', size: 'sm', className: 'ms-auto' })}
      href={`${API_URL}${path}${query ? `?${query}` : ''}`}
      data-testid={testId}
    >
      <Download aria-hidden="true" />
      {label ?? t('exportCsv')}
    </a>
  );
}

/** Export of a list, over the chosen days or, when none are chosen, the full history. */
export function ExportLink({ kind }: { kind: ExportKind }) {
  const t = useTranslations('billing');
  const range = useDateRange();
  return (
    <div className="flex flex-wrap items-end gap-3 px-4 pt-3">
      <DateRange {...range} open={t('exportFullHistory')} />
      <CsvLink path={`/api/billing/exports/${kind}`} query={rangeParams(range)} testId={`export-${kind}`} />
    </div>
  );
}
