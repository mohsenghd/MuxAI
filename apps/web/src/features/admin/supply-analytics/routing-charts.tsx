'use client';

import { routingDistributionSchema, type RoutingDistributionDto } from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatDateTime, formatInteger, formatPercent, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { ApiError, apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, useAdminModels, useProviders } from '../supply/shared.tsx';
import { KEY, useAccounts, usePools, useSyntheticAccounts } from './data.ts';
import { shareBps } from './figures.ts';
import { BarList, RangePicker, Stat, Stats, SyntheticBadge, SyntheticNotice, Unavailable, Unknown, useRange } from './marks.tsx';
import { UsageReport } from './usage-report.tsx';

const WINDOWS = [1, 24, 168, 720] as const;

export function Distribution({ data }: { data: RoutingDistributionDto }) {
  const t = useTranslations('supply-analytics.routing');
  const locale = useUiLocale();
  const accounts = useAccounts();
  const providers = useProviders();
  const models = useAdminModels();
  const pools = usePools();
  const synthetic = useSyntheticAccounts();
  const count = (value: string | number) => formatInteger(value, locale);
  const nameOf = (row: RoutingDistributionDto['rows'][number]) =>
    accounts.data?.rows.find((a) => a.id === row.accountId)?.displayName ?? providers.data?.find((p) => p.id === row.providerId)?.name ?? row.routeId;
  // One row per route, account and pool: without the model and pool, rows of one account look alike.
  const routeOf = (row: RoutingDistributionDto['rows'][number]) =>
    [
      models.data?.find((m) => m.routes.some((r) => r.id === row.routeId))?.displayName ?? row.routeId,
      row.poolId && (pools.data?.find((p) => p.id === row.poolId)?.name ?? row.poolId),
    ]
      .filter(Boolean)
      .join(' · ');
  const maxRefusals = data.refusals.reduce((m, r) => (BigInt(r.count) > m ? BigInt(r.count) : m), 0n);
  return (
    <div className="grid grid-cols-1 gap-4">
      <p className="text-xs text-fg-muted">{t('period', { from: formatDateTime(data.from, locale), to: formatDateTime(data.to, locale) })}</p>
      <Stats>
        {(['served', 'failed', 'noRoute', 'withFailover'] as const).map((key) => (
          <Stat key={key} label={t(`outcomes.${key}`)}>
            {count(data.requests[key])}
          </Stat>
        ))}
      </Stats>
      <h3 className="font-medium">{t('requestsTitle')}</h3>
      {data.rows.length === 0 ? (
        <p className="text-fg-muted">{t('noAttempts')}</p>
      ) : (
        <BarList
          label={t('requestsTitle')}
          items={data.rows.map((row) => ({
            key: `${row.routeId}:${row.accountId}:${row.poolId}`,
            share: Number(row.shareBps ?? 0),
            value: row.shareBps === null ? t('noShare') : formatPercent(Number(row.shareBps), locale),
            name: (
              <>
                <bdi>{nameOf(row)}</bdi> {row.accountId && synthetic.has(row.accountId) && <SyntheticBadge />}
                <bdi className="block text-xs text-fg-muted">{routeOf(row)}</bdi>
                <span className="block text-xs text-fg-muted">
                  {t('rowCounts', { attempts: count(row.attempts), successes: count(row.successes), failures: count(row.failures) })}
                  {' · '}
                  {t('latency')} {row.averageLatencyMs === null ? <Unknown /> : t('ms', { value: count(row.averageLatencyMs) })}
                </span>
              </>
            ),
          }))}
        />
      )}
      <h3 className="font-medium">{t('refusalsTitle')}</h3>
      {data.refusals.length === 0 ? (
        <p className="text-fg-muted">{t('noRefusals')}</p>
      ) : (
        <BarList
          label={t('refusalsTitle')}
          items={data.refusals.map((r) => ({
            key: r.reason,
            name: t.has(`reasons.${r.reason}`) ? t(`reasons.${r.reason}`) : r.reason,
            share: shareBps(String(r.count), maxRefusals),
            value: count(r.count),
          }))}
        />
      )}
    </div>
  );
}

/** Charts of the routing dashboard, from `routing/distribution` and the token totals. */
export function RoutingCharts() {
  const t = useTranslations('supply-analytics.routing');
  const range = useRange('today');
  const synthetic = useSyntheticAccounts();
  const [hours, setHours] = useState<number>(24);
  const query = useQuery({
    queryKey: [...KEY, 'distribution', hours],
    queryFn: () => apiData(`${BASE}/routing/distribution?hours=${hours}`, routingDistributionSchema),
    retry: false,
  });
  const missing = query.error instanceof ApiError && query.error.status === 404;
  return (
    <RequireOperator>
      <div className="grid grid-cols-1 gap-4">
        <SyntheticNotice show={synthetic.size > 0} />
        {missing ? (
          <>
            <Unavailable title={t('requestsTitle')} body={t('requestsBody')} />
            <Unavailable title={t('refusalsTitle')} body={t('refusalsBody')} />
          </>
        ) : (
          <Card>
            <CardHeader title={t('dashboardTitle')} />
            <CardBody className="grid grid-cols-1 gap-3">
              <label className="grid max-w-xs gap-1 text-sm">
                {t('window')}
                <Select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                  {WINDOWS.map((h) => (
                    <option key={h} value={h}>
                      {t(`windows.h${h}`)}
                    </option>
                  ))}
                </Select>
              </label>
              <QueryState query={query}>{(data) => <Distribution data={data} />}</QueryState>
            </CardBody>
          </Card>
        )}
        <Card>
          <CardHeader title={t('tokensTitle')} description={t('tokensHint')} />
          <CardBody className="grid grid-cols-1 gap-3">
            <RangePicker state={range} />
            <UsageReport groupBy="account" interval={range.interval} />
          </CardBody>
        </Card>
      </div>
    </RequireOperator>
  );
}
