'use client';

import {
  creditAllocationsDtoSchema,
  subscriptionUsageReportDtoSchema,
  usageReportDtoSchema,
  usageReportGroupSchema,
  type CreditAllocationsDto,
  type UsageReportDto,
  type UsageReportGroup,
} from '@muxai/contracts';
import { CardBody, CardHeader, Field, formatDate, formatDay, formatInteger, Money, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { DataTable } from '@/components/data-table';
import { DateRange, rangeParams, useDateRange } from '@/components/date-range';
import { QueryState } from '@/components/page';
import { Stats } from '@/components/stat';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { CsvLink } from './exports.tsx';

const BASE = '/api/billing/reports';

function useUsd() {
  const locale = useUiLocale();
  return (value: string, signed = false) => <Money value={value} locale={locale} precision="cost" signed={signed} />;
}

function UsageRows({ report }: { report: UsageReportDto }) {
  const t = useTranslations('billing.reports');
  const locale = useUiLocale();
  const usd = useUsd();
  const n = (value: number) => formatInteger(value, locale);
  const { totals, groupBy } = report;
  const name = (row: UsageReportDto['rows'][number]) => {
    if (groupBy === 'day') return formatDay(row.key, locale);
    if (row.key === '') return groupBy === 'api_key' ? t('noKey') : t('noUser');
    return row.label;
  };
  return (
    <>
      <div className="px-4">
        <Stats
          items={[
            [t('requests'), n(totals.requests)],
            [t('walletCharged'), usd(totals.walletCharged)],
            [t('refunded'), usd(totals.refunded)],
            [t('allowanceUsed'), usd(totals.allowanceUsed)],
          ]}
        />
      </div>
      <DataTable
        testId="usage-report-table"
        label={t('usage')}
        rows={report.rows}
        rowKey={(r) => r.key}
        empty={t('empty')}
        columns={[
          {
            header: t(`groups.${groupBy}`),
            cell: (r) => (
              <>
                <bdi className="break-all">{name(r)}</bdi>
                <span className="block text-xs text-fg-muted">
                  {t('requests')}: {n(r.requests)}
                </span>
              </>
            ),
          },
          {
            header: t('tokens'),
            cell: (r) => (
              <span className="block text-xs">
                <span className="block">
                  {t('inputTokens')}: {n(r.inputTokens + r.cachedInputTokens + r.cacheWriteTokens)}
                </span>
                <span className="block">
                  {t('outputTokens')}: {n(r.outputTokens)}
                </span>
              </span>
            ),
          },
          { header: t('walletCharged'), cell: (r) => usd(r.walletCharged) },
          { header: t('refunded'), cell: (r) => usd(r.refunded) },
          { header: t('allowanceUsed'), cell: (r) => usd(r.allowanceUsed) },
        ]}
      />
    </>
  );
}

function Usage({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('billing.reports');
  const [groupBy, setGroupBy] = useState<UsageReportGroup>('day');
  const range = useDateRange();
  const query = rangeParams(range, { groupBy });
  const report = useQuery({
    queryKey: ['ws', workspaceId, 'usage-report', query],
    queryFn: () => apiData(`${BASE}/usage?${query}`, usageReportDtoSchema),
  });
  // A member's report covers only their own usage, so grouping by member or key says nothing there.
  const groups = usageReportGroupSchema.options.filter((g) => isAdmin || g === 'day' || g === 'model');
  return (
    <div className="grid gap-3">
      <CardHeader title={isAdmin ? t('usage') : t('myUsage')} />
      <div className="flex flex-wrap items-end gap-3 px-4">
        <Field id="usage-group" label={t('groupBy')}>
          <Select id="usage-group" className="w-40" value={groupBy} onChange={(e) => setGroupBy(e.target.value as UsageReportGroup)}>
            {groups.map((g) => (
              <option key={g} value={g}>
                {t(`groups.${g}`)}
              </option>
            ))}
          </Select>
        </Field>
        <DateRange {...range} open={t('last30')} />
        {isAdmin && <CsvLink path={`${BASE}/usage/export`} query={query} testId="export-usage-report" />}
      </div>
      <QueryState query={report} rows={4}>
        {(data) => <UsageRows report={data} />}
      </QueryState>
    </div>
  );
}

function Subscriptions({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('billing.reports');
  const locale = useUiLocale();
  const usd = useUsd();
  const range = useDateRange();
  const query = rangeParams(range);
  const report = useQuery({
    queryKey: ['ws', workspaceId, 'subscription-report', query],
    queryFn: () => apiData(`${BASE}/subscriptions${query ? `?${query}` : ''}`, subscriptionUsageReportDtoSchema),
  });
  return (
    <div className="grid gap-3">
      <CardHeader title={t('allowance')} />
      <div className="flex flex-wrap items-end gap-3 px-4">
        <DateRange {...range} open={t('last30')} />
        {isAdmin && <CsvLink path={`${BASE}/subscriptions/export`} query={query} testId="export-subscription-report" />}
      </div>
      <QueryState query={report} rows={3}>
        {(data) => (
          <DataTable
            testId="subscription-report-table"
            label={t('allowance')}
            rows={data.rows}
            rowKey={(r) => `${r.seatId}:${r.periodStart}:${r.userId ?? ''}`}
            empty={t('noAllowanceUse')}
            columns={[
              {
                header: t('plan'),
                cell: (r) => (
                  <>
                    <bdi>{r.planName}</bdi>
                    <span className="block text-xs text-fg-muted">
                      {t('seat', { number: formatInteger(r.seatPosition, locale) })}
                      {r.userName && ` · ${r.userName}`}
                    </span>
                  </>
                ),
              },
              { header: t('period'), cell: (r) => `${formatDate(r.periodStart, locale)} – ${formatDate(r.periodEnd, locale)}` },
              { header: t('limit'), cell: (r) => usd(r.limit) },
              { header: t('used'), cell: (r) => usd(r.used) },
              { header: t('requests'), cell: (r) => formatInteger(r.requests, locale) },
            ]}
          />
        )}
      </QueryState>
    </div>
  );
}

function Movements({ wallet }: { wallet: NonNullable<CreditAllocationsDto['wallet']> }) {
  const t = useTranslations('billing.reports');
  const types = useTranslations('billing.transactions.types');
  const locale = useUiLocale();
  const usd = useUsd();
  return (
    <>
      <div className="px-4">
        <Stats
          items={[
            [t('opening'), usd(wallet.opening)],
            [t('closing'), usd(wallet.closing)],
          ]}
        />
      </div>
      <DataTable
        label={t('movements')}
        rows={wallet.movements}
        rowKey={(m) => m.type}
        empty={t('noMovements')}
        columns={[
          { header: t('movements'), cell: (m) => types(m.type) },
          { header: t('amount'), cell: (m) => usd(m.amount, true) },
          { header: t('count'), cell: (m) => formatInteger(m.transactions, locale) },
        ]}
      />
    </>
  );
}

function Allocations({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('billing.reports');
  const budgets = useTranslations('billing.budgets');
  const usd = useUsd();
  const range = useDateRange();
  const query = rangeParams(range);
  const report = useQuery({
    queryKey: ['ws', workspaceId, 'credit-allocations', query],
    queryFn: () => apiData(`${BASE}/credit-allocations${query ? `?${query}` : ''}`, creditAllocationsDtoSchema),
  });
  return (
    <div className="grid gap-3 pb-3">
      <CardHeader title={isAdmin ? t('allocations') : t('myAllocation')} />
      {isAdmin && (
        <div className="flex flex-wrap items-end gap-3 px-4">
          <DateRange {...range} open={t('last30')} />
        </div>
      )}
      <QueryState query={report} rows={3}>
        {(data) => (
          <>
            {data.wallet && <Movements wallet={data.wallet} />}
            {data.members.length === 0 ? (
              <CardBody className="text-fg-muted">{t('noAllocation')}</CardBody>
            ) : (
              <DataTable
                testId="allocation-table"
                label={budgets('memberBudgets')}
                rows={data.members}
                rowKey={(b) => b.scopeId}
                empty={t('noAllocation')}
                columns={[
                  { header: budgets('name'), cell: (b) => b.name ?? (isAdmin ? b.scopeId : t('you')) },
                  { header: budgets('limit'), cell: (b) => usd(b.limit) },
                  { header: budgets('consumed'), cell: (b) => usd(b.consumed) },
                  { header: budgets('remaining'), cell: (b) => usd(b.remaining) },
                  { header: budgets('period'), cell: (b) => budgets(b.period) },
                ]}
              />
            )}
          </>
        )}
      </QueryState>
    </div>
  );
}

/** "My usage" for a member; the workspace's reports for an admin. The server decides what each sees. */
export function Reports({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  return (
    <div className="grid grid-cols-1 divide-y divide-border">
      <Usage workspaceId={workspaceId} isAdmin={isAdmin} />
      <Subscriptions workspaceId={workspaceId} isAdmin={isAdmin} />
      <Allocations workspaceId={workspaceId} isAdmin={isAdmin} />
    </div>
  );
}
