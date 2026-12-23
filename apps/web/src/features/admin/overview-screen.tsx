'use client';

import { financialSummaryDtoSchema } from '@muxai/contracts';
import { buttonVariants, formatInteger, formatUsd } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Stats } from '@/components/stat';
import { Status } from '@/components/status';
import { Link } from '@/i18n/navigation';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { useGatewayHealth, useSystemHealth } from './health-screen.tsx';

function Overview() {
  const t = useTranslations('admin.overview');
  const metric = useTranslations('admin.reports.metrics');
  const locale = useUiLocale();
  const [from] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString());
  const summary = useQuery({
    queryKey: ['admin', 'summary', '30d'],
    queryFn: () => apiData(`/api/admin/billing/summary?from=${encodeURIComponent(from)}`, financialSummaryDtoSchema),
  });
  const system = useSystemHealth();
  const gateway = useGatewayHealth();
  const usd = (value: string) => <bdi>{formatUsd(value, locale)}</bdi>;

  return (
    <div className="grid grid-cols-1 gap-4">
      <PageHeader title={t('title')} description={t('subtitle')} />
      <QueryState query={summary}>
        {(s) => (
          <Stats
            items={[
              [metric('netServiceRevenue'), usd(s.netServiceRevenue)],
              [metric('grossProfit'), usd(s.grossProfit)],
              [metric('deposits'), usd(s.deposits)],
              [metric('creditLiability'), usd(s.creditLiability)],
            ]}
          />
        )}
      </QueryState>
      <QueryState query={system}>
        {(s) => (
          <Stats
            items={[
              [t('system'), <Status key="s" value={s.status} />],
              [
                t('unconfirmed'),
                gateway.data ? formatInteger(gateway.data.unconfirmedSettlements, locale) : gateway.isError ? t('unknown') : '…',
              ],
              [
                t('recentFailures'),
                gateway.data ? formatInteger(gateway.data.recentFailures.length, locale) : gateway.isError ? t('unknown') : '…',
              ],
            ]}
          />
        )}
      </QueryState>
      <div className="flex flex-wrap gap-2">
        {(
          [
            ['/admin/payments', t('reviewPayments')],
            ['/admin/customers', t('customers')],
            ['/admin/reports', t('reports')],
            ['/admin/health', t('health')],
          ] as const
        ).map(([href, label]) => (
          <Link key={href} href={href} className={buttonVariants({ variant: 'secondary' })}>
            {label}
          </Link>
        ))}
      </div>
    </div>
  );
}

export function AdminOverviewScreen() {
  return (
    <RequireOperator>
      <Overview />
    </RequireOperator>
  );
}
