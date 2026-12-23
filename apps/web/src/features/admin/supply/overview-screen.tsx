'use client';

import { SUPPLY_NOT_IN_SERVICE_REASONS, supplyOverviewSchema } from '@muxai/contracts';
import { Badge, buttonVariants, Card, CardBody, CardHeader, formatDateTime, formatInteger, formatList, formatPercent, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { DataTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { SectionTabs } from '@/components/section-tabs';
import { Stats } from '@/components/stat';
import { Link } from '@/i18n/navigation';
import { ApiError, apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { MarginBreaches, ProcurementPlan } from './margin-procurement.tsx';
import { PlanningRateLink } from './planning-rate-link.tsx';
import { BASE, seg, useValueLabel } from './shared.tsx';
import { UnavailableNote } from './unavailable.tsx';

/** As the contract, except that a reason this build does not know yet must not blank the screen. */
export const overviewSchema = supplyOverviewSchema.extend({
  accounts: supplyOverviewSchema.shape.accounts.extend({
    notInService: z.array(z.object({ accountId: z.string(), accountName: z.string(), reasons: z.array(z.string()) })),
  }),
});
type Overview = z.infer<typeof overviewSchema>;

/**
 * What the figures leave out because the router cannot use it, with the server's reasons. An account
 * with two reasons is counted once in the total and under each reason. `list` adds the accounts.
 */
export function NotInService({ rows, list = true }: { rows: Overview['accounts']['notInService']; list?: boolean }) {
  const t = useTranslations('supply.overview');
  const locale = useUiLocale();
  const n = (value: number) => formatInteger(value, locale);
  if (rows.length === 0) return null;
  const known = (reason: string) => (SUPPLY_NOT_IN_SERVICE_REASONS as readonly string[]).includes(reason);
  const reasonText = (reason: string) => t(`notInServiceReasons.${known(reason) ? reason : 'other'}`);
  const codes = [...SUPPLY_NOT_IN_SERVICE_REASONS, ...rows.flatMap((row) => row.reasons).filter((r) => !known(r))];
  const summary = [...new Set(codes.map(reasonText))].flatMap((text) => {
    const count = rows.filter((row) => row.reasons.some((r) => reasonText(r) === text)).length;
    return count ? [t('reasonCount', { reason: text, count: n(count) })] : [];
  });
  const line = t('notInService', { count: n(rows.length), reasons: formatList(summary, locale) });
  if (!list)
    return (
      <p className="text-sm text-warning" data-testid="not-in-service-summary">
        {line}
      </p>
    );
  return (
    <details className="text-sm" data-testid="not-in-service">
      <summary className="cursor-pointer text-warning">{line}</summary>
      <ul className="mt-2 grid gap-1">
        {rows.map((row) => (
          <li key={row.accountId}>
            <Link className="underline" href={`/admin/supply/subscriptions?account=${seg(row.accountId)}`}>
              <bdi>{row.accountName}</bdi>
            </Link>
            <span className="text-fg-muted">: {formatList([...new Set(row.reasons.map(reasonText))], locale)}</span>
            {/* Inline, so they wrap under the row on a narrow screen. */}
            {row.reasons.includes('NO_PLANNING_RATE') && (
              <span className="ms-3 inline-block">
                <PlanningRateLink accountId={row.accountId} />
              </span>
            )}
            {row.reasons.includes('NO_ACTIVE_POOL') && (
              <Link className="ms-3 inline-block underline" href="/admin/supply/pools">
                {t('toPools')}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function OverviewView({ data: d }: { data: Overview }) {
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
      <NotInService rows={d.accounts.notInService} />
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
        {d.accounts.notInService.length > 0 && (
          <CardBody className="grid gap-1">
            <NotInService rows={d.accounts.notInService} list={false} />
            <p className="text-sm text-fg-muted">{t('capacityExcludes')}</p>
          </CardBody>
        )}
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
        <CardBody className="grid gap-1">
          {/* Both sides of "days of cover" are of the accounts in service. */}
          <p className="text-sm text-fg-muted">{t('paceInServiceOnly')}</p>
          <NotInService rows={d.accounts.notInService} list={false} />
        </CardBody>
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
  const query = useQuery({
    queryKey: ['admin', 'supply', 'overview'],
    queryFn: () => apiData(`${BASE}/overview`, overviewSchema),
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
