'use client';

import {
  financialSummaryDtoSchema,
  ledgerCheckDtoSchema,
  reconciliationHoldDtoSchema,
  supplyReconciliationSchema,
  reconciliationUsageDtoSchema,
  resolvedDtoSchema,
  resolveHoldRequestSchema,
  resolveUsageRequestSchema,
  routeUsageDtoSchema,
  statedUsageSchema,
  type FinancialSummaryDto,
  type ReconciliationHoldDto,
  type ReconciliationUsageDto,
} from '@muxai/contracts';
import { Badge, bpsToPercent, Button, Card, CardBody, CardHeader, formatDateTime, formatInteger, formatList, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { aboveBound, useCostBoundHint } from './cost-bound.tsx';
import { ActionDialog, digits, integer, money, text } from '@/components/action-dialog';
import { PagedTable, QueryTable } from '@/components/data-table';
import { DateRange, rangeParams, useDateRange } from '@/components/date-range';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { SectionTabs } from '@/components/section-tabs';
import { Stats } from '@/components/stat';
import { apiData, apiPage } from '@/lib/api/client';
import { useAccountOptions } from './supply/shared.tsx';
import { orUnavailable } from './supply/unavailable.tsx';
import { ClosedWallets, FinancialReport } from './financial-report.tsx';
import { Margin } from './margin.tsx';
import { useUiLocale } from '@/lib/locale';

const BASE = '/api/admin/billing';

/** Every money figure of the summary, in the order it is shown and exported. */
export const SUMMARY_MONEY = [
  'netServiceRevenue',
  'supplierCost',
  'grossProfit',
  'creditLiability',
  'walletLiability',
  'deferredRevenue',
  'deposits',
  'depositRefunds',
  'subscriptionPayments',
  'subscriptionRefunds',
  'subscriptionRevenue',
  'meteredUsage',
  'paidUsage',
  'promoUsage',
  'usageRefunds',
  'writtenOff',
  'creditGranted',
  'creditExpired',
  'resellerTransfers',
] as const satisfies readonly (keyof FinancialSummaryDto)[];

/** Values are server-made decimal strings and labels are ours; quoting keeps the file well formed. */
function toCsv(rows: [string, string][]): string {
  return '\uFEFF' + rows.map((row) => row.map((v) => `"${v.replaceAll('"', '""')}"`).join(',')).join('\r\n');
}

export function SummaryStats({ summary }: { summary: FinancialSummaryDto }) {
  const t = useTranslations('admin.reports');
  const locale = useUiLocale();
  return (
    <Stats
      items={[
        ...SUMMARY_MONEY.map(
          (key) => [t(`metrics.${key}`), <bdi key={key}>{formatUsd(summary[key], locale)}</bdi>] as [string, React.ReactNode],
        ),
        [t('metrics.grossMargin'), <Margin key="m" bps={summary.grossMarginBps} pending={summary.pendingCostRecords} />],
        [t('metrics.pendingCostRecords'), formatInteger(summary.pendingCostRecords, locale)],
      ]}
    />
  );
}

function Summary() {
  const t = useTranslations('admin.reports');
  const range = useDateRange();
  const { from, to } = range;
  const query = rangeParams(range);
  const summary = useQuery({
    queryKey: ['admin', 'summary', query],
    queryFn: () => apiData(`${BASE}/summary${query ? `?${query}` : ''}`, financialSummaryDtoSchema),
  });

  const download = (data: FinancialSummaryDto) => {
    const rows: [string, string][] = [
      [t('csvMetric'), t('csvValue')],
      [t('from'), from || t('beginning')],
      [t('to'), to || t('now')],
      ...SUMMARY_MONEY.map((key): [string, string] => [`${t(`metrics.${key}`)} (USD)`, data[key]]),
      [t('metrics.grossMargin'), data.grossMarginBps === null || data.pendingCostRecords > 0 ? '' : `${bpsToPercent(data.grossMarginBps)}%`],
      [t('metrics.pendingCostRecords'), String(data.pendingCostRecords)],
    ];
    const url = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'muxai-financial-summary.csv';
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <DateRange {...range} open={t('allTime')} />
        <Button variant="secondary" className="ms-auto" disabled={!summary.data} onClick={() => summary.data && download(summary.data)}>
          <Download aria-hidden="true" />
          {t('exportCsv')}
        </Button>
      </div>
      <p className="text-xs text-fg-muted">{t('depositsNote')}</p>
      <QueryState query={summary} rows={8}>
        {(data) => <SummaryStats summary={data} />}
      </QueryState>
    </>
  );
}

function RouteCosts() {
  const t = useTranslations('admin.reports');
  const locale = useUiLocale();
  const usage = useQuery({
    queryKey: ['admin', 'route-usage'],
    queryFn: () => apiData('/api/admin/gateway/route-usage?days=30', z.array(routeUsageDtoSchema)),
  });
  const n = (value: number) => formatInteger(value, locale);
  return (
    <Card>
      <CardHeader title={t('routeCosts')} description={t('routeCostsHint')} />
      <QueryTable
        query={usage}
        label={t('routeCosts')}
        empty={t('noUsage')}
        rowKey={(r) => r.routeId}
        columns={[
          {
            header: t('model'),
            cell: (r) => (
              <>
                <Ltr className="break-all">{r.modelId}</Ltr>
                <span className="block text-xs text-fg-muted">{r.providerName}</span>
              </>
            ),
          },
          { header: t('attempts'), cell: (r) => `${n(r.successes)} / ${n(r.attempts)}` },
          { header: t('inputTokens'), cell: (r) => n(r.inputTokens) },
          { header: t('outputTokens'), cell: (r) => n(r.outputTokens) },
          { header: t('metrics.supplierCost'), cell: (r) => <bdi>{formatUsd(r.supplierCost, locale, { precision: 'cost' })}</bdi> },
          { header: t('unmetered'), cell: (r) => n(r.unmeteredAttempts) },
        ]}
      />
    </Card>
  );
}

const USAGE_FIELDS = ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'images', 'requests'] as const;

/** The supplier-expense books against their sources. Late costs are explained, not differences. */
function SupplyExpenses() {
  const t = useTranslations('admin.supplyReconciliation');
  const locale = useUiLocale();
  const accounts = useAccountOptions();
  const query = useQuery({
    queryKey: ['admin', 'supply', 'expense-reconciliation'],
    queryFn: () => apiData('/api/admin/supply/economics/reconciliation', supplyReconciliationSchema),
    retry: false,
  });
  return orUnavailable(
    query.error,
    <Card data-testid="supply-reconciliation">
      <CardHeader title={t('title')} description={t('hint')} />
      <CardBody>
        <QueryState query={query}>
          {(data) => (
            <div className="grid gap-2">
              <p>
                <Badge tone={data.ok ? 'success' : 'danger'}>{data.ok ? t('ok') : t('differences')}</Badge>{' '}
                <span className="text-xs text-fg-muted">{formatDateTime(data.checkedAt, locale)}</span>
              </p>
              {data.differences.map((d) => (
                <p key={`${d.check}:${d.subject}`} className="text-xs">
                  {t(`checks.${d.check}`)} <Ltr className="break-all">{d.subject}</Ltr>: {t('expected')} <Ltr>{d.expected}</Ltr>، {t('actual')}{' '}
                  <Ltr>{d.actual}</Ltr>
                </p>
              ))}
              {data.lateCosts && data.lateCosts.length > 0 && (
                <div className="grid gap-1 text-xs">
                  <p className="font-medium">{t('lateTitle')}</p>
                  <p className="text-fg-muted">{t('lateHint')}</p>
                  {data.lateCosts.map((c) => (
                    <p key={c.accountId}>
                      {t.rich('late', {
                        account: () => <bdi>{accounts.data?.find((a) => a.id === c.accountId)?.displayName ?? c.accountId}</bdi>,
                        amount: () => <Ltr>{formatUsd(c.amount, locale, { precision: 'cost' })}</Ltr>,
                        date: formatDateTime(c.closedUntil, locale),
                      })}
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}
        </QueryState>
      </CardBody>
    </Card>,
  );
}

export function Reconciliation() {
  const t = useTranslations('admin.reconciliation');
  const locale = useUiLocale();
  const check = useQuery({ queryKey: ['admin', 'ledger-check'], queryFn: () => apiData(`${BASE}/reconciliation`, ledgerCheckDtoSchema) });
  const usd = (value: string) => <bdi>{formatUsd(value, locale, { precision: 'cost' })}</bdi>;
  const supplierCost = { name: 'supplierCost', label: t('supplierCost'), type: 'money' as const, hint: t('supplierCostHint') };
  const boundHint = useCostBoundHint();
  const costField = (row: ReconciliationUsageDto | ReconciliationHoldDto) => ({ ...supplierCost, hint: [supplierCost.hint, boundHint(row)].filter(Boolean).join(' ') });
  const resolve = (path: string) => (body: unknown) => apiData(`${BASE}/reconciliation/${path}/resolve`, resolvedDtoSchema, { method: 'POST', body });
  const reasonList = (codes: string[]) => formatList(codes.map((c) => (t.has(`reasonCodes.${c}`) ? t(`reasonCodes.${c}`) : c)), locale);
  return (
    <>
      <Card>
        <CardHeader
          title={t('ledger')}
          actions={
            <Button size="sm" variant="secondary" loading={check.isFetching} onClick={() => void check.refetch()}>
              {t('runCheck')}
            </Button>
          }
        />
        <CardBody>
          <QueryState query={check}>
            {(data) => (
              <div className="grid gap-2">
                <p>
                  <Badge tone={data.ok ? 'success' : 'danger'}>{data.ok ? t('balanced') : t('differences')}</Badge>{' '}
                  <span className="text-xs text-fg-muted">{formatDateTime(data.checkedAt, locale)}</span>
                </p>
                {data.differences.map((d) => (
                  <p key={`${d.check}:${d.subject}`} className="text-xs">
                    <Ltr className="break-all">{`${d.check} ${d.subject}`}</Ltr>: {t('expected')} {usd(d.expected)}، {t('actual')} {usd(d.actual)}
                  </p>
                ))}
              </div>
            )}
          </QueryState>
        </CardBody>
      </Card>
      <SupplyExpenses />
      <Card>
        <CardHeader title={t('holds')} description={t('holdsHint')} />
        <PagedTable<ReconciliationHoldDto>
          label={t('holds')}
          queryKey={['admin', 'holds']}
          fetchPage={(cursor) => apiPage(`${BASE}/reconciliation/holds`, reconciliationHoldDtoSchema, { cursor })}
          rowKey={(h) => h.reservationId}
          empty={t('noHolds')}
          columns={[
            {
              header: t('workspace'),
              cell: (h) => (
                <>
                  <bdi>{h.workspaceName}</bdi>
                  <Ltr className="block text-xs break-all text-fg-muted">{h.requestId}</Ltr>
                </>
              ),
            },
            { header: t('model'), cell: (h) => <Ltr className="break-all">{h.modelId}</Ltr> },
            { header: t('held'), cell: (h) => usd(h.held) },
            { header: t('reason'), cell: (h) => (h.reason ? reasonList(h.reason.split(',')) : '—') },
          ]}
          actions={(h) => (
            <ActionDialog
              trigger={t('resolve')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('resolve')}
              description={t('resolveHoldHint')}
              submitLabel={t('resolve')}
              danger
              success={t('saved')}
              initial={{ action: 'release' }}
              fields={[
                { name: 'action', label: t('action'), type: 'select', options: ['release', 'settle'].map((v) => ({ value: v, label: t(v) })) },
                ...USAGE_FIELDS.map((name) => ({
                  name,
                  label: t(name),
                  type: 'number' as const,
                  visible: (v: Record<string, unknown>) => v.action === 'settle',
                })),
                costField(h),
                { name: 'reason', label: t('reason'), type: 'textarea' },
              ]}
              recover={aboveBound(resolve(`holds/${h.reservationId}`))}
              toBody={(v) => ({
                action: v.action,
                ...(v.action === 'settle'
                  ? { usage: statedUsageSchema.parse(Object.fromEntries(USAGE_FIELDS.map((f) => [f, integer(v, f) ?? 0]))) }
                  : {}),
                supplierCost: digits(v, 'supplierCost') === '' ? null : money(v, 'supplierCost'),
                reason: text(v, 'reason'),
              })}
              schema={resolveHoldRequestSchema}
              submit={(body) =>
                apiData(`${BASE}/reconciliation/holds/${h.reservationId}/resolve`, resolvedDtoSchema, { method: 'POST', body })
              }
            />
          )}
        />
      </Card>
      <Card>
        <CardHeader title={t('usage')} description={t('usageHint')} />
        <PagedTable<ReconciliationUsageDto>
          label={t('usage')}
          queryKey={['admin', 'reconciliation-usage']}
          fetchPage={(cursor) => apiPage(`${BASE}/reconciliation/usage`, reconciliationUsageDtoSchema, { cursor })}
          rowKey={(u) => u.usageRecordId}
          empty={t('noUsage')}
          columns={[
            {
              header: t('workspace'),
              cell: (u) => (
                <>
                  <bdi>{u.workspaceName}</bdi>
                  <Ltr className="block text-xs break-all text-fg-muted">{u.requestId}</Ltr>
                </>
              ),
            },
            { header: t('reason'), cell: (u) => <span className="text-xs">{reasonList(u.reasons)}</span> },
            { header: t('charged'), cell: (u) => usd(u.charged) },
            { header: t('writtenOff'), cell: (u) => usd(u.writtenOff) },
          ]}
          actions={(u) => (
            <ActionDialog
              trigger={u.reasons.includes('OVERAGE_SPLIT_UNKNOWN') ? t('stateCost') : t('resolve')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={u.reasons.includes('OVERAGE_SPLIT_UNKNOWN') ? t('stateCost') : t('resolve')}
              description={u.reasons.includes('OVERAGE_SPLIT_UNKNOWN') ? t('stateCostBody') : undefined}
              submitLabel={u.reasons.includes('OVERAGE_SPLIT_UNKNOWN') ? t('stateCost') : t('resolve')}
              danger
              success={t('saved')}
              fields={[
                costField(u),
                { name: 'collectUncharged', label: t('collect'), type: 'checkbox' },
                { name: 'reason', label: t('reason'), type: 'textarea' },
              ]}
              recover={aboveBound(resolve(`usage/${u.usageRecordId}`))}
              toBody={(v) => ({
                supplierCost: money(v, 'supplierCost'),
                collectUncharged: v.collectUncharged,
                reason: text(v, 'reason'),
              })}
              schema={resolveUsageRequestSchema}
              submit={(body) =>
                apiData(`${BASE}/reconciliation/usage/${u.usageRecordId}/resolve`, resolvedDtoSchema, { method: 'POST', body })
              }
            />
          )}
        />
      </Card>
    </>
  );
}

export function AdminReportsScreen() {
  const t = useTranslations('admin.reports');
  return (
    <RequireOperator>
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SectionTabs
        label={t('title')}
        tabs={[
          ['summary', t('tabSummary'), <Summary key="s" />],
          ['report', t('tabReport'), <FinancialReport key="rp" />],
          ['closed', t('tabClosed'), <ClosedWallets key="cw" />],
          ['costs', t('routeCosts'), <RouteCosts key="c" />],
          ['reconciliation', t('tabReconciliation'), <Reconciliation key="r" />],
        ]}
      />
    </RequireOperator>
  );
}
