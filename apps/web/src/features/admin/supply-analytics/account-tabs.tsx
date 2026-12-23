'use client';

import {
  quotaReconciliationSchema,
  quotaSnapshotSchema,
  routingDecisionSchema,
  supplyExpenseSchema,
  type QuotaReconciliationDto,
  type QuotaSnapshotDto,
  type RoutingDecisionDto,
  type SupplyAccountDto,
  type SupplyExpenseDto,
} from '@muxai/contracts';
import { formatDateTime, formatInteger, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { PagedTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { ApiError, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, seg } from '../supply/shared.tsx';
import { AccountEconomics } from './account-economics.tsx';
import { KEY, useSyntheticAccounts } from './data.ts';
import { Amount, RangePicker, SourceMark, SyntheticNotice, Unavailable, Unknown, UnknownAttempts, useRange } from './marks.tsx';
import { useUsage } from './usage-report.tsx';
import { QuotaWindows } from './usage-screen.tsx';

export function UsageLabel() {
  return useTranslations('supply-analytics.tabs')('usage');
}
export function EconomicsLabel() {
  return useTranslations('supply-analytics.tabs')('economics');
}
export function HistoryLabel() {
  return useTranslations('supply-analytics.tabs')('history');
}

type TabProps = { account: SupplyAccountDto };

export function UsageTab({ account }: TabProps) {
  const t = useTranslations('supply-analytics.usage');
  const locale = useUiLocale();
  const synthetic = useSyntheticAccounts();
  const range = useRange('today');
  const summary = useUsage('account', range.interval);
  return (
    <div className="grid grid-cols-1 gap-4">
      <SyntheticNotice show={synthetic.has(account.id)} />
      <h3 className="font-medium">{t('windowsTitle')}</h3>
      <QuotaWindows accounts={[account]} cards />
      <h3 className="font-medium">{t('tokensTitle')}</h3>
      <RangePicker state={range} />
      {range.interval && (
        <QueryState query={summary}>
          {({ rows }) => {
            const row = rows.find((r) => r.key === account.id);
            const count = (value: string) => <Ltr className="font-semibold">{formatInteger(value, locale)}</Ltr>;
            return row ? (
              <div className="grid justify-items-start gap-1 text-sm">
                <span>{t('requests')} {count(row.requests)}</span>
                <span>{t('inputTokens')} {count(row.inputTokens)}</span>
                <span>{t('outputTokens')} {count(row.outputTokens)}</span>
                <SourceMark source={row.usageSource} confidence={row.confidence} />
                <UnknownAttempts count={row.unknownUsageAttempts} />
              </div>
            ) : (
              <p className="text-sm">{t('noActivity')}</p>
            );
          }}
        </QueryState>
      )}
      <p className="text-xs text-fg-muted">{t('tokensSource')}</p>
      <Unavailable title={t('trendTitle')} body={t('trendBody')} />
    </div>
  );
}

export function EconomicsTab({ account }: TabProps) {
  const synthetic = useSyntheticAccounts();
  return (
    <div className="grid grid-cols-1 gap-4">
      <SyntheticNotice show={synthetic.has(account.id)} />
      <AccountEconomics accountId={account.id} />
    </div>
  );
}

/** Routing decisions that chose this account. */
function RequestHistory({ accountId }: { accountId: string }) {
  const t = useTranslations('supply-analytics.history');
  const locale = useUiLocale();
  const fetchPage = (cursor?: string) => apiPage(`${BASE}/routing/decisions`, routingDecisionSchema, { accountId, cursor });
  const probe = useQuery({ queryKey: [...KEY, 'decisions-probe', accountId], queryFn: () => fetchPage(), retry: false });
  if (probe.error instanceof ApiError && probe.error.status === 404) return <Unavailable title={t('requestsTitle')} body={t('requestsBody')} />;
  return (
    <>
      <h3 className="font-medium">{t('requestsTitle')}</h3>
      <PagedTable<RoutingDecisionDto>
        label={t('requestsTitle')}
        queryKey={[...KEY, 'decisions', accountId]}
        fetchPage={fetchPage}
        empty={t('noRequests')}
        rowKey={(r) => r.id}
        columns={[
          { header: t('when'), cell: (r) => formatDateTime(r.createdAt, locale) },
          { header: t('request'), cell: (r) => <Ltr className="break-all">{r.requestId}</Ltr> },
          { header: t('model'), cell: (r) => <Ltr>{r.modelId}</Ltr> },
          { header: t('outcome'), cell: (r) => t(`routingOutcomes.${r.outcome}`) },
          { header: t('attempts'), cell: (r) => formatInteger(r.attempts, locale) },
          { header: t('failovers'), cell: (r) => formatInteger(r.failovers, locale) },
        ]}
      />
    </>
  );
}

export function HistoryTab({ account }: TabProps) {
  const t = useTranslations('supply-analytics.history');
  const locale = useUiLocale();
  const id = account.id;
  const whole = (value: string | null) => (value === null ? <Unknown /> : <bdi>{formatInteger(value, locale)}</bdi>);
  return (
    <div className="grid grid-cols-1 gap-4">
      <h3 className="font-medium">{t('financial')}</h3>
      <PagedTable<SupplyExpenseDto>
        label={t('financial')}
        queryKey={[...KEY, 'expenses', id]}
        fetchPage={(cursor) => apiPage(`${BASE}/expenses`, supplyExpenseSchema, { accountId: id, cursor })}
        empty={t('noExpenses')}
        rowKey={(r) => r.id}
        columns={[
          { header: t('paidAt'), cell: (r) => formatDateTime(r.paidAt, locale) },
          { header: t('kind'), cell: (r) => t(`kinds.${r.kind}`) },
          { header: t('original'), cell: (r) => <Ltr>{`${r.originalAmount} ${r.currency}`}</Ltr> },
          { header: t('amount'), cell: (r) => <Amount value={r.amount} /> },
          { header: t('recognized'), cell: (r) => <Amount value={r.recognizedToDate} /> },
          { header: t('reference'), cell: (r) => (r.reference ? <Ltr>{r.reference}</Ltr> : '—') },
        ]}
      />
      <h3 className="font-medium">{t('reports')}</h3>
      <PagedTable<QuotaSnapshotDto>
        label={t('reports')}
        queryKey={[...KEY, 'snapshots', id]}
        fetchPage={(cursor) => apiPage(`${BASE}/accounts/${seg(id)}/snapshots`, quotaSnapshotSchema, { cursor })}
        empty={t('noReports')}
        rowKey={(r) => r.id}
        columns={[
          { header: t('when'), cell: (r) => formatDateTime(r.reportedAt, locale) },
          { header: t('consumed'), cell: (r) => whole(r.consumed) },
          { header: t('allowance'), cell: (r) => whole(r.allowance) },
          { header: t('source'), cell: (r) => <SourceMark source={r.usageSource} confidence={r.confidence} /> },
          { header: t('outcome'), cell: (r) => t(`outcomes.${r.outcome}`) },
        ]}
      />
      <h3 className="font-medium">{t('reconciliations')}</h3>
      <PagedTable<QuotaReconciliationDto>
        label={t('reconciliations')}
        queryKey={[...KEY, 'reconciliations', id]}
        fetchPage={(cursor) => apiPage(`${BASE}/reconciliations`, quotaReconciliationSchema, { accountId: id, cursor })}
        empty={t('noReconciliations')}
        rowKey={(r) => r.id}
        columns={[
          { header: t('when'), cell: (r) => formatDateTime(r.createdAt, locale) },
          { header: t('previous'), cell: (r) => whole(r.previousConsumed) },
          { header: t('reported'), cell: (r) => whole(r.reportedConsumed) },
          { header: t('difference'), cell: (r) => <Ltr>{r.difference}</Ltr> },
          { header: t('resulting'), cell: (r) => whole(r.resultingConsumed) },
          { header: t('source'), cell: (r) => <SourceMark source={r.usageSource} confidence={r.confidence} /> },
        ]}
      />
      <RequestHistory accountId={id} />
    </div>
  );
}
