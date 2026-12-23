'use client';

import { supplyOverviewSchema, type SupplyOverviewDto } from '@muxai/contracts';
import { Badge, buttonVariants, Card, CardBody, CardHeader, formatDateTime, formatInteger, formatPercent, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { DataTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { SectionTabs } from '@/components/section-tabs';
import { Stats } from '@/components/stat';
import { Link } from '@/i18n/navigation';
import { ApiError, apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { MarginBreaches, ProcurementPlan } from './margin-procurement.tsx';
import { BASE, useValueLabel } from './shared.tsx';
import { UnavailableNote } from './unavailable.tsx';

export function OverviewView({ data: d }: { data: SupplyOverviewDto }) {
  const t = useTranslations('supply.overview');
  const label = useValueLabel();
  const locale = useUiLocale();
  const n = (value: string | number) => formatInteger(value, locale);
  const usd = (value: string) => <Ltr>{formatUsd(value, locale)}</Ltr>;
  const month = d.month;
  return (
    <div className="grid grid-cols-1 gap-4">
      <p className="text-xs text-fg-muted">{t('asOf', { time: formatDateTime(d.asOf, locale) })}</p>
      <Stats
        items={[
          [t('active'), n(d.accounts.active)],
          [t('expiring'), n(d.accounts.expiring)],
          [t('degraded'), n(d.accounts.degraded)],
          [t('procurement'), usd(month.procurementPaid)],
          [t('expense'), usd(month.recognizedExpense)],
          [t('revenue'), usd(month.attributedNetRevenue)],
          [t('profit'), usd(month.grossProfit)],
          [t('margin'), month.grossMarginBps === null ? <span className="text-sm font-normal text-fg-muted">{t('noMargin')}</span> : formatPercent(month.grossMarginBps, locale)],
        ]}
      />
      <p className="text-xs text-fg-muted">
        {t('monthSince', { time: formatDateTime(month.from, locale) })}
        {month.pendingCostRecords > 0 && <> {t('pendingCost', { count: n(month.pendingCostRecords) })}</>}
      </p>
      {/* What the money figures above rest on: a profit built on estimates must say so. */}
      <p className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        <Badge tone={month.usageSource === 'ESTIMATED' || month.confidence === 'LOW' ? 'warning' : 'neutral'}>
          {label(month.usageSource)} · {label(`confidence_${month.confidence}`)}
        </Badge>
        {month.grossProfitBasis === 'BEFORE_UNUSED_CAPACITY_COST' && <span className="text-warning">{t('beforeUnused')}</span>}
        {month.unknownUsageAttempts > 0 && <span className="text-warning">{t('unknownUsage', { count: n(month.unknownUsageAttempts) })}</span>}
      </p>
      <div className="flex flex-wrap gap-2">
        <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href="/admin/supply/renewals">
          {t('toRenewals')}
        </Link>
        <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href="/admin/supply/subscriptions">
          {t('toSubscriptions')}
        </Link>
      </div>
      <Card>
        <CardHeader title={t('capacity')} description={t('capacityHint')} />
        {d.capacity === null ? (
          <CardBody>
            <p className="text-fg-muted">{t('capacityUnknown')}</p>
          </CardBody>
        ) : (
          <>
            <DataTable
              label={t('capacity')}
              rows={d.capacity.byUnit}
              rowKey={(r) => r.unit}
              empty={t('noCapacity')}
              columns={[
                { header: t('unit'), cell: (r) => label(r.unit) },
                { header: t('accounts'), cell: (r) => n(r.accounts) },
                { header: t('allowance'), cell: (r) => n(r.allowance) },
                { header: t('consumed'), cell: (r) => n(r.consumed) },
                { header: t('reserved'), cell: (r) => n(r.reserved) },
                { header: t('available'), cell: (r) => n(r.available) },
                { header: t('utilization'), cell: (r) => (r.utilizationBps === null ? '—' : formatPercent(r.utilizationBps, locale)) },
                {
                  header: t('source'),
                  cell: (r) => (
                    <Badge tone={r.usageSource === 'ESTIMATED' || r.confidence === 'LOW' ? 'warning' : 'neutral'}>
                      {label(r.usageSource)} · {label(`confidence_${r.confidence}`)}
                    </Badge>
                  ),
                },
              ]}
            />
            {d.capacity.accountsWithoutQuota > 0 && (
              <CardBody>
                <p className="text-sm text-warning">{t('withoutQuota', { count: n(d.capacity.accountsWithoutQuota) })}</p>
              </CardBody>
            )}
          </>
        )}
      </Card>
      <Card>
        <CardHeader title={t('reserve')} description={t('reserveHint')} />
        <DataTable
          label={t('reserve')}
          rows={d.forecast.capacityReserve}
          rowKey={(r) => r.unit}
          empty={t('noCapacity')}
          columns={[
            { header: t('unit'), cell: (r) => label(r.unit) },
            { header: t('available'), cell: (r) => n(r.available) },
            { header: t('dailyAverage'), cell: (r) => (r.averageDailyUnits === null ? t('notMeasurable') : n(r.averageDailyUnits)) },
            { header: t('daysOfCover'), cell: (r) => (r.daysOfCover === null ? '—' : `≈ ${n(r.daysOfCover)}`) },
          ]}
        />
      </Card>
    </div>
  );
}

function Overview() {
  const t = useTranslations('supply.overview');
  const query = useQuery({
    queryKey: ['admin', 'supply', 'overview'],
    queryFn: () => apiData(`${BASE}/overview`, supplyOverviewSchema),
    retry: false,
  });
  return query.error instanceof ApiError && query.error.status === 404 ? (
    <UnavailableNote />
  ) : (
    <QueryState query={query}>{(data) => <OverviewView data={data} />}</QueryState>
  );
}

function Tabbed() {
  const t = useTranslations('supply.overview');
  return (
    <>
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SectionTabs
        label={t('title')}
        tabs={[
          ['summary', t('tabSummary'), <Overview key="s" />],
          ['margin', t('tabMargin'), <MarginBreaches key="m" />],
          ['procurement', t('tabProcurement'), <ProcurementPlan key="p" />],
        ]}
      />
    </>
  );
}

export function OverviewScreen() {
  return (
    <RequireOperator>
      <Tabbed />
    </RequireOperator>
  );
}
