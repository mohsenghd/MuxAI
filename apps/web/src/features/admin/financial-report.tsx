'use client';

import {
  adminWorkspaceDtoSchema,
  closedWalletDtoSchema,
  financialReportDtoSchema,
  reportGroupSchema,
  type FinancialReportDto,
  type ReportGroup,
} from '@muxai/contracts';
import {
  bpsToPercent,
  buttonVariants,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Field,
  formatDateTime,
  formatDay,
  formatInteger,
  formatUsd,
  Input,
  Ltr,
  moneyToNano,
  Select,
} from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { ChartColumn, Download } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { QueryTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { Stats } from '@/components/stat';
import { API_URL, apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { SpendChart } from '../overview/spend-chart.tsx';

const BASE = '/api/admin/billing';

/** Horizontal bars for groups without a time axis; widths are BigInt ratios of the largest amount. */
function Bars({ rows }: { rows: { key: string; label: string; amount: string }[] }) {
  const locale = useUiLocale();
  const amounts = rows.map((r) => moneyToNano(r.amount));
  const max = amounts.reduce((a, b) => (b > a ? b : a), 0n) || 1n;
  return (
    <ul className="grid gap-2">
      {rows.map((row, i) => (
        <li key={row.key}>
          <span className="flex flex-wrap justify-between gap-2 text-xs">
            <bdi className="min-w-0 break-all">{row.label}</bdi>
            <bdi>{formatUsd(row.amount, locale, { precision: 'cost' })}</bdi>
          </span>
          <span aria-hidden="true" className="mt-1 block h-2 rounded-sm bg-surface-muted">
            <span
              className="block h-full rounded-sm bg-accent"
              style={{ width: `${amounts[i]! > 0n ? Number((amounts[i]! * 1000n) / max) / 10 : 0}%` }}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}

function Result({ report }: { report: FinancialReportDto }) {
  const t = useTranslations('admin.report');
  const metrics = useTranslations('admin.reports.metrics');
  const locale = useUiLocale();
  const n = (value: number) => formatInteger(value, locale);
  const usd = (value: string) => <bdi>{formatUsd(value, locale, { precision: 'cost' })}</bdi>;
  const { rows, totals, volume } = report;
  const label = (row: (typeof rows)[number]) =>
    report.groupBy === 'day' ? formatDay(row.key, locale) : row.label || t('noSupplier');
  const hasAmounts = rows.some((r) => moneyToNano(r.usageRevenue) !== 0n || moneyToNano(r.supplierCost) !== 0n);

  // Days with nothing to report stay in the charts but would bury the table in zero rows.
  const listed = rows.filter(
    (r) =>
      r.requests > 0 ||
      r.pendingCostRecords > 0 ||
      [r.usageRevenue, r.subscriptionRevenue, r.promoUsage, r.writtenOff, r.supplierCost].some((v) => moneyToNano(v) !== 0n),
  );

  return (
    <>
      <Stats
        items={[
          [metrics('netServiceRevenue'), usd(totals.netServiceRevenue)],
          [metrics('supplierCost'), usd(totals.supplierCost)],
          [metrics('grossProfit'), usd(totals.grossProfit)],
          [metrics('grossMargin'), totals.grossMarginBps === null ? '—' : <bdi key="m">{bpsToPercent(totals.grossMarginBps)}%</bdi>],
          [t('requests'), n(volume.requests)],
          [t('activeWorkspaces'), n(volume.activeWorkspaces)],
          [t('inputTokens'), n(volume.inputTokens)],
          [t('outputTokens'), n(volume.outputTokens)],
          [metrics('pendingCostRecords'), n(totals.pendingCostRecords)],
        ]}
      />
      {moneyToNano(report.unallocatedSubscriptionRevenue) !== 0n && (
        <p className="text-xs text-fg-muted">
          {t('unallocated')} {usd(report.unallocatedSubscriptionRevenue)}
        </p>
      )}
      {!hasAmounts ? (
        <Card>
          <EmptyState icon={ChartColumn} title={t('noData')} description={t('noDataBody')} />
        </Card>
      ) : (
        (['usageRevenue', 'supplierCost'] as const).map((field) => (
          <Card key={field}>
            <CardHeader title={t(`charts.${field}`)} />
            <CardBody>
              {report.groupBy === 'day' ? (
                <SpendChart
                  caption={t(`charts.${field}`)}
                  days={rows.map((r) => ({ date: r.key, amount: r[field], requests: r.requests }))}
                />
              ) : (
                <Bars rows={rows.map((r) => ({ key: r.key, label: label(r), amount: r[field] }))} />
              )}
            </CardBody>
          </Card>
        ))
      )}
      <Card>
        <CardHeader title={t('rows')} />
        <QueryTable
          testId="report-table"
          query={{ data: listed, error: null, refetch: () => undefined }}
          label={t('rows')}
          empty={t('noData')}
          rowKey={(r) => r.key}
          columns={[
            {
              header: t(`groups.${report.groupBy}`),
              cell: (r) => (
                <>
                  <bdi className="break-all">{label(r)}</bdi>
                  <span className="block text-xs text-fg-muted">
                    {t('requests')}: {n(r.requests)}
                  </span>
                </>
              ),
            },
            { header: metrics('paidUsage'), cell: (r) => usd(r.usageRevenue) },
            { header: metrics('subscriptionRevenue'), cell: (r) => usd(r.subscriptionRevenue) },
            { header: metrics('supplierCost'), cell: (r) => usd(r.supplierCost) },
            {
              header: metrics('grossProfit'),
              cell: (r) => (
                <>
                  {usd(r.grossProfit)}
                  {r.pendingCostRecords > 0 && (
                    <span className="block text-xs text-warning">
                      {metrics('pendingCostRecords')}: {n(r.pendingCostRecords)}
                    </span>
                  )}
                </>
              ),
            },
            {
              header: metrics('grossMargin'),
              cell: (r) => (r.grossMarginBps === null ? '—' : <bdi>{bpsToPercent(r.grossMarginBps)}%</bdi>),
            },
          ]}
        />
      </Card>
    </>
  );
}

export function FinancialReport() {
  const t = useTranslations('admin.report');
  const reports = useTranslations('admin.reports');
  const [groupBy, setGroupBy] = useState<ReportGroup>('day');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const params = new URLSearchParams({ groupBy });
  if (from) params.set('from', `${from}T00:00:00.000Z`);
  if (to) params.set('to', new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000).toISOString());
  if (workspaceId) params.set('workspaceId', workspaceId);
  const query = params.toString();
  const workspaces = useQuery({
    queryKey: ['admin', 'workspaces', 'options'],
    queryFn: () => apiPage('/api/admin/workspaces', adminWorkspaceDtoSchema, { limit: 100 }),
  });
  const report = useQuery({
    queryKey: ['admin', 'financial-report', query],
    queryFn: () => apiData(`${BASE}/report?${query}`, financialReportDtoSchema),
  });

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field id="report-group" label={t('groupBy')}>
          <Select id="report-group" className="w-40" value={groupBy} onChange={(e) => setGroupBy(e.target.value as ReportGroup)}>
            {reportGroupSchema.options.map((g) => (
              <option key={g} value={g}>
                {t(`groups.${g}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="report-from" label={reports('from')}>
          <Input id="report-from" type="date" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field id="report-to" label={reports('to')}>
          <Input id="report-to" type="date" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <Field id="report-workspace" label={t('workspace')}>
          <Select id="report-workspace" className="w-52" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
            <option value="">{t('allWorkspaces')}</option>
            {workspaces.data?.data.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        </Field>
        <a
          className={buttonVariants({ variant: 'secondary', className: 'ms-auto' })}
          href={`${API_URL}${BASE}/report/export?${query}`}
          data-testid="export-report"
        >
          <Download aria-hidden="true" />
          {reports('exportCsv')}
        </a>
      </div>
      <p className="text-xs text-fg-muted">{t('rangeHint')}</p>
      <QueryState query={report} rows={8}>
        {(data) => <Result report={data} />}
      </QueryState>
    </>
  );
}

export function ClosedWallets() {
  const t = useTranslations('admin.closedWallets');
  const locale = useUiLocale();
  const wallets = useQuery({
    queryKey: ['admin', 'closed-wallets'],
    queryFn: () => apiData(`${BASE}/closed-wallets`, z.array(closedWalletDtoSchema)),
  });
  return (
    <Card>
      <CardHeader title={t('title')} description={t('hint')} />
      <QueryTable
        testId="closed-wallets-table"
        query={wallets}
        label={t('title')}
        empty={t('empty')}
        rowKey={(w) => w.workspaceId}
        columns={[
          {
            header: t('workspace'),
            cell: (w) => (
              <>
                <bdi className="font-medium">{w.workspaceName}</bdi>
                <Ltr className="block text-xs break-all text-fg-muted">{w.workspaceId}</Ltr>
              </>
            ),
          },
          { header: t('closedAt'), cell: (w) => formatDateTime(w.closedAt, locale) },
          { header: t('available'), cell: (w) => <bdi>{formatUsd(w.available, locale, { precision: 'cost' })}</bdi> },
          { header: t('reserved'), cell: (w) => <bdi>{formatUsd(w.reserved, locale, { precision: 'cost' })}</bdi> },
        ]}
      />
    </Card>
  );
}
