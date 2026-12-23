'use client';

import { supplyUsageSchema, type SupplyUsageDto } from '@muxai/contracts';
import { formatDateTime, formatInteger, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { QueryState } from '@/components/page';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, useAdminModels } from '../supply/shared.tsx';
import { KEY, useSyntheticAccounts, useUsageNames } from './data.ts';
import { shareBps } from './figures.ts';
import { BarList, SourceMark, Stat, Stats, SyntheticBadge, UnknownAttempts } from './marks.tsx';
import type { Interval } from './ranges.ts';

export type UsageGroup = 'account' | 'pool' | 'group' | 'agreement' | 'supplier' | 'model';

/** What the capacity engine counted in a range. It is not billing. */
export function useUsage(groupBy: UsageGroup, interval: Interval | null) {
  return useQuery({
    queryKey: [...KEY, 'usage', groupBy, interval],
    queryFn: () => apiData(`${BASE}/usage?${new URLSearchParams({ groupBy, ...interval! })}`, supplyUsageSchema),
    enabled: interval !== null,
    retry: false,
  });
}

const tokensOf = (row: { inputTokens: string; outputTokens: string }) => BigInt(row.inputTokens) + BigInt(row.outputTokens);

/** One measure over time as columns, with the same numbers in a table. */
function Series({ title, points, value }: { title: string; points: SupplyUsageDto['series']; value: 'requests' | 'tokens' }) {
  const t = useTranslations('supply-analytics.usage');
  const locale = useUiLocale();
  const max = points.reduce((m, p) => (BigInt(p[value]) > m ? BigInt(p[value]) : m), 0n);
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return null;
  return (
    <figure className="grid gap-1" data-testid="series">
      <figcaption className="text-sm font-medium">
        {title} <span className="font-normal text-fg-muted">{t('peak', { value: formatInteger(max, locale) })}</span>
      </figcaption>
      {/* Time runs left to right in both languages; the dates below say which end is which. */}
      <div dir="ltr" aria-hidden="true" className="flex h-24 items-end overflow-hidden border-b border-border-strong">
        {points.map((p) => (
          <span key={p.at} className="min-w-0 flex-1 rounded-t bg-accent" style={{ height: `${shareBps(p[value], max) / 100}%` }} />
        ))}
      </div>
      <div dir="ltr" className="flex justify-between gap-2 text-xs text-fg-muted">
        <bdi>{formatDateTime(first.at, locale)}</bdi>
        <bdi>{formatDateTime(last.at, locale)}</bdi>
      </div>
      <details className="text-sm">
        <summary>{t('asTable')}</summary>
        <ul className="max-h-48 overflow-y-auto">
          {points.map((p) => (
            <li key={p.at} className="flex justify-between gap-3">
              <span>{formatDateTime(p.at, locale)}</span>
              <Ltr>{formatInteger(p[value], locale)}</Ltr>
            </li>
          ))}
        </ul>
      </details>
    </figure>
  );
}

export function UsageFigures({ data, groupBy }: { data: SupplyUsageDto; groupBy: UsageGroup }) {
  const t = useTranslations('supply-analytics.usage');
  const locale = useUiLocale();
  const synthetic = useSyntheticAccounts();
  const names = useUsageNames(groupBy);
  const models = useAdminModels();
  const count = (value: string | bigint) => formatInteger(value, locale);
  const { totals } = data;
  const max = data.rows.reduce((m, r) => (tokensOf(r) > m ? tokensOf(r) : m), 0n);
  const nameOf = (row: SupplyUsageDto['rows'][number]) => {
    if (row.key === null) return groupBy === 'group' ? t('outsideGroups') : t('outsidePools');
    return row.label ?? (groupBy === 'model' ? models.data?.find((m) => m.id === row.key)?.displayName : names.get(row.key)) ?? row.key;
  };
  return (
    <div className="grid grid-cols-1 gap-4">
      <Stats>
        <Stat label={t('requests')}>{count(totals.requests)}</Stat>
        <Stat label={t('inputTokens')}>{count(totals.inputTokens)}</Stat>
        <Stat label={t('outputTokens')}>{count(totals.outputTokens)}</Stat>
      </Stats>
      <div className="grid justify-items-start gap-1">
        <SourceMark source={totals.usageSource} confidence={totals.confidence} />
        <UnknownAttempts count={totals.unknownUsageAttempts} />
      </div>
      {data.rows.length === 0 ? (
        <p className="text-fg-muted">{t('noActivity')}</p>
      ) : (
        <BarList
          label={t('tokensTitle')}
          items={data.rows.map((r) => ({
            key: r.key ?? 'outside',
            share: shareBps(tokensOf(r).toString(), max),
            value: count(tokensOf(r)),
            name: (
              <>
                <bdi>{nameOf(r)}</bdi> {groupBy === 'account' && r.key && synthetic.has(r.key) && <SyntheticBadge />}
                <span className="block text-xs text-fg-muted">{t('rowRequests', { count: count(r.requests) })}</span>
                <SourceMark source={r.usageSource} confidence={r.confidence} />
                <UnknownAttempts count={r.unknownUsageAttempts} />
              </>
            ),
          }))}
        />
      )}
      {groupBy === 'group' && <p className="text-xs text-fg-muted">{t('nestedGroups')}</p>}
      <Series title={t('requestsOverTime')} points={data.series} value="requests" />
      <Series title={t('tokensOverTime')} points={data.series} value="tokens" />
      <p className="text-xs text-fg-muted">{t('tokensSource')}</p>
    </div>
  );
}

export function UsageReport({ groupBy, interval }: { groupBy: UsageGroup; interval: Interval | null }) {
  const query = useUsage(groupBy, interval);
  if (!interval) return null;
  return <QueryState query={query}>{(data) => <UsageFigures data={data} groupBy={groupBy} />}</QueryState>;
}
