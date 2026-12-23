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
import { useActiveWorkspace } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';
import { MyBudgetCard } from '../billing/budgets.tsx';
import { Allowance } from '../billing/subscriptions.tsx';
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

function Overview({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('overview');
  const locale = useUiLocale();
  const budgets = useTranslations('billing.budgets');
  const overview = useQuery({ queryKey: ['ws', workspaceId, 'overview'], queryFn: api.overview });
  const recent = useQuery({ queryKey: ['ws', workspaceId, 'usage', 'recent'], queryFn: () => api.usage(undefined, 5) });

  return (
    <div className="grid grid-cols-1 gap-4">
      <QueryState query={overview} rows={6}>
        {(data) => (
          <>
            <dl className={data.wallet ? 'grid gap-3 sm:grid-cols-2 lg:grid-cols-4' : 'grid gap-3 sm:grid-cols-2'}>
              {data.wallet && (
                <>
                  <Stat label={t('available')}>
                    <Money value={data.wallet.available} locale={locale} tomanPerUsd={data.wallet.tomanPerUsd} />
                  </Stat>
                  <Stat label={t('reserved')}>
                    <Money value={data.wallet.reserved} locale={locale} precision="cost" />
                  </Stat>
                </>
              )}
              <Stat label={data.wallet ? t('spend30d') : t('mySpend30d')}>
                <Money value={data.spend30d} locale={locale} precision="cost" />
              </Stat>
              <Stat label={data.wallet ? t('requests30d') : t('myRequests30d')}>{formatInteger(data.requests30d, locale)}</Stat>
            </dl>
            {data.wallet && (
              <p className="text-xs text-fg-muted">{t('rate', { rate: formatToman(data.wallet.tomanPerUsd, locale) })}</p>
            )}
            {/* Admins see these only when they have one; a member is told when there is none. */}
            {data.budget ? (
              <MyBudgetCard budget={data.budget} title={budgets('myBudget')} />
            ) : (
              !isAdmin && (
                <Card>
                  <CardHeader title={budgets('myBudget')} />
                  <CardBody className="text-fg-muted">{t('noBudget')}</CardBody>
                </Card>
              )
            )}
            {data.allowance ? (
              <Allowance allowance={data.allowance} />
            ) : (
              !isAdmin && (
                <Card>
                  <CardHeader title={t('allowance')} />
                  <CardBody className="text-fg-muted">{t('noAllowance')}</CardBody>
                </Card>
              )
            )}
            <Card>
              <CardHeader title={data.wallet ? t('dailySpend') : t('myDailySpend')} description={t('dailySpendHint')} />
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
                  isAdmin && <Link href="/api-access" className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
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
  const workspace = useActiveWorkspace();
  return (
    <>
      <PageHeader
        title={t('title')}
        description={workspace?.role === 'MEMBER' ? t('memberSubtitle') : t('subtitle')}
        actions={
          workspace?.role === 'ADMIN' && (
            <Link href="/billing" className={buttonVariants({ variant: 'secondary' })}>
              {t('topUp')}
            </Link>
          )
        }
      />
      <RequireWorkspace>{(ws) => <Overview workspaceId={ws.id} isAdmin={ws.isAdmin} />}</RequireWorkspace>
    </>
  );
}
