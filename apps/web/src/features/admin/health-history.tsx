'use client';

import { providerHealthHistoryDtoSchema, type ProviderHealthHistoryDto } from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatDateTime, formatInteger, formatPercent, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { QueryState } from '@/components/page';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

export type PeriodState = 'ok' | 'failed' | 'unknown';

/** Every period of the range; one the server has no checks for is unknown, never healthy. */
export function timeline(history: ProviderHealthHistoryDto): { start: number; state: PeriodState }[] {
  const width = history.bucketMinutes * 60_000;
  const from = Date.parse(history.from);
  const to = Date.parse(history.to);
  if (width <= 0) return [];
  const buckets = new Map(history.buckets.map((b) => [Date.parse(b.start), b]));
  const anchor = buckets.keys().next().value ?? from;
  const periods = [];
  for (let start = anchor - Math.ceil((anchor - from) / width) * width; start < to; start += width) {
    const bucket = buckets.get(start);
    const state: PeriodState = !bucket || bucket.checks === 0 ? 'unknown' : bucket.failures > 0 ? 'failed' : 'ok';
    periods.push({ start, state });
  }
  return periods;
}

const COLOURS: Record<PeriodState, string> = {
  ok: 'bg-success',
  failed: 'bg-danger',
  unknown: 'border border-dashed border-border-strong',
};

export function HealthHistory({ providerId }: { providerId: string }) {
  const t = useTranslations('admin.history');
  const locale = useUiLocale();
  const n = (value: number) => formatInteger(value, locale);
  const history = useQuery({
    queryKey: ['admin', 'providers', providerId, 'health-history'],
    queryFn: () =>
      apiData(
        `/api/admin/providers/${encodeURIComponent(providerId)}/health-history?hours=24`,
        providerHealthHistoryDtoSchema,
      ),
  });

  return (
    <Card>
      <CardHeader title={t('title')} description={t('hint')} />
      <QueryState query={history} rows={3}>
        {(data) => {
          const periods = timeline(data);
          const count = (state: PeriodState) => n(periods.filter((p) => p.state === state).length);
          return (
            <CardBody className="grid gap-3" data-testid="health-history">
              <p>
                {data.availability === null
                  ? t('noChecks')
                  : t('availability', {
                      percent: formatPercent(Math.round(data.availability * 100), locale),
                      checks: n(data.checks),
                      failures: n(data.failures),
                    })}
              </p>
              <div aria-hidden="true" dir="ltr" className="flex h-6 items-stretch gap-px">
                {periods.map((period) => (
                  <span
                    key={period.start}
                    title={`${formatDateTime(new Date(period.start).toISOString(), locale)}: ${t(period.state)}`}
                    className={`min-w-0 flex-1 rounded-sm ${COLOURS[period.state]}`}
                  />
                ))}
              </div>
              <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted">
                {(['ok', 'failed', 'unknown'] as const).map((state) => (
                  <li key={state} className="flex items-center gap-1.5">
                    <span aria-hidden="true" className={`size-3 rounded-sm ${COLOURS[state]}`} />
                    {t(state)}: {count(state)}
                  </li>
                ))}
              </ul>
              {data.recentFailures.length > 0 && (
                <ul className="grid gap-1 text-xs">
                  {data.recentFailures.map((failure) => (
                    <li key={failure.checkedAt}>
                      {formatDateTime(failure.checkedAt, locale)}
                      {failure.detail && <Ltr className="ms-2 break-all text-fg-muted">{failure.detail}</Ltr>}
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          );
        }}
      </QueryState>
    </Card>
  );
}
