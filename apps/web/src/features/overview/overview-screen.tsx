'use client';

import { buttonVariants, Card, CardBody, CardHeader, EmptyState, formatInteger, formatToman, Money } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { ChartColumn } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { api } from '@/lib/api/endpoints';
import { useUiLocale } from '@/lib/locale';
import { UsageTable } from '../billing/usage-table.tsx';
import { SpendChart } from './spend-chart.tsx';

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Card className="p-4">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums">{children}</dd>
    </Card>
  );
}

function Overview({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('overview');
  const locale = useUiLocale();
  const overview = useQuery({ queryKey: ['ws', workspaceId, 'overview'], queryFn: api.overview });
  const recent = useQuery({ queryKey: ['ws', workspaceId, 'usage', 'recent'], queryFn: () => api.usage(undefined, 5) });

  return (
    <div className="grid grid-cols-1 gap-4">
      <QueryState query={overview} rows={6}>
        {(data) => (
          <>
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label={t('available')}>
                <Money value={data.wallet.available} locale={locale} tomanPerUsd={data.wallet.tomanPerUsd} />
              </Stat>
              <Stat label={t('reserved')}>
                <Money value={data.wallet.reserved} locale={locale} precision="cost" />
              </Stat>
              <Stat label={t('spend30d')}>
                <Money value={data.spend30d} locale={locale} precision="cost" />
              </Stat>
              <Stat label={t('requests30d')}>{formatInteger(data.requests30d, locale)}</Stat>
            </dl>
            <p className="text-xs text-fg-muted">
              {t('rate', { rate: formatToman(data.wallet.tomanPerUsd, locale) })}
            </p>
            <Card>
              <CardHeader title={t('dailySpend')} description={t('dailySpendHint')} />
              <CardBody>
                {data.dailySpend.some((d) => d.requests > 0 || /[1-9]/.test(d.amount)) ? (
                  <SpendChart days={data.dailySpend} />
                ) : (
                  <EmptyState icon={ChartColumn} title={t('noSpend')} description={t('noSpendBody')} />
                )}
              </CardBody>
            </Card>
          </>
        )}
      </QueryState>
      <Card>
        <CardHeader
          title={t('recentRequests')}
          actions={
            <Link href="/billing" className={buttonVariants({ variant: 'link', size: 'sm' })}>
              {t('allUsage')}
            </Link>
          }
        />
        <QueryState query={recent}>
          {(page) =>
            page.data.length ? (
              <UsageTable rows={page.data} />
            ) : (
              <EmptyState
                title={t('noRequests')}
                description={t('noRequestsBody')}
                action={
                  <Link href="/api-access" className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
                    {t('createKey')}
                  </Link>
                }
              />
            )
          }
        </QueryState>
      </Card>
    </div>
  );
}

export function OverviewScreen() {
  const t = useTranslations('overview');
  return (
    <>
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <Link href="/billing" className={buttonVariants({ variant: 'secondary' })}>
            {t('topUp')}
          </Link>
        }
      />
      <RequireWorkspace>{(ws) => <Overview workspaceId={ws.id} />}</RequireWorkspace>
    </>
  );
}
