'use client';

import {
  buttonVariants,
  Card,
  EmptyState,
  formatDate,
  formatDateTime,
  formatToman,
  formatUsd,
  formatInteger,
  LoadMore,
  Ltr,
  Money,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Receipt, Wallet } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { creditLotDtoSchema } from '@muxai/contracts';
import { z } from 'zod';
import { DataTable, QueryTable } from '@/components/data-table';
import { Reference } from '@/components/reference';
import { useEnumLabel } from '@/components/status';
import { apiData } from '@/lib/api/client';
import { Budgets, MyBudget } from './budgets.tsx';
import { AllowanceCard, Subscriptions } from './subscriptions.tsx';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { api } from '@/lib/api/endpoints';
import { usePagedList } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';
import { PaymentStatusBadge } from './status.tsx';
import { ExportLink } from './exports.tsx';
import { Reports } from './reports.tsx';
import { TopUpDialog } from './top-up-dialog.tsx';
import { HeldCredit } from './holds.tsx';
import { UsageTable } from './usage-table.tsx';
import { VolumeDiscountCard } from './volume-discount.tsx';

function Transactions({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.transactions');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const list = usePagedList(['ws', workspaceId, 'transactions'], api.transactions);

  return (
    <QueryState query={{ data: list.rows, error: list.error, refetch: list.refetch }}>
      {(rows) =>
        rows.length === 0 ? (
          <EmptyState icon={Wallet} title={t('empty')} description={t('emptyBody')} />
        ) : (
          <>
            <DataTable
              testId="transactions-table"
              label={t('title')}
              rows={rows}
              rowKey={(row) => row.id}
              empty={t('empty')}
              columns={[
                {
                  header: t('type'),
                  cell: (row) => (
                    <>
                      {t(`types.${row.type}`)}
                      <span className="block text-xs text-fg-muted">{formatDateTime(row.createdAt, locale)}</span>
                      {row.note && <span className="block text-xs break-words text-fg-muted">{row.note}</span>}
                    </>
                  ),
                },
                {
                  header: t('availableDelta'),
                  cell: (row) => <Money value={row.availableDelta} locale={locale} precision="cost" signed />,
                },
                {
                  header: t('reservedDelta'),
                  cell: (row) => <Money value={row.reservedDelta} locale={locale} precision="cost" signed />,
                },
                {
                  header: t('original'),
                  cell: (row) =>
                    row.original ? (
                      <bdi>
                        {row.original.currency === 'TOMAN'
                          ? formatToman(row.original.amount, locale)
                          : `${formatInteger(row.original.amount, locale)} ${row.original.currency}`}
                      </bdi>
                    ) : (
                      '—'
                    ),
                },
                {
                  header: t('reference'),
                  cell: (row) => <Reference value={row.externalReference ?? row.relatedRequestId ?? row.id} />,
                },
              ]}
            />
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
              label={common('loadMore')}
            />
          </>
        )
      }
    </QueryState>
  );
}

function Usage({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.usage');
  const common = useTranslations('common');
  const list = usePagedList(['ws', workspaceId, 'usage', 'all'], (cursor) => api.usage(cursor));

  return (
    <QueryState query={{ data: list.rows, error: list.error, refetch: list.refetch }}>
      {(rows) =>
        rows.length === 0 ? (
          <EmptyState title={t('empty')} description={t('emptyBody')} />
        ) : (
          <>
            <UsageTable rows={rows} />
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
              label={common('loadMore')}
            />
          </>
        )
      }
    </QueryState>
  );
}

function Payments({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.payments');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const list = usePagedList(['ws', workspaceId, 'payments'], api.payments);

  return (
    <QueryState query={{ data: list.rows, error: list.error, refetch: list.refetch }}>
      {(rows) =>
        rows.length === 0 ? (
          <EmptyState icon={Receipt} title={t('empty')} description={t('emptyBody')} />
        ) : (
          <>
            <DataTable
              testId="payments-table"
              label={t('title')}
              rows={rows}
              rowKey={(row) => row.id}
              empty={t('empty')}
              columns={[
                {
                  header: t('invoice'),
                  cell: (row) => (
                    <>
                      <Ltr>{row.invoiceNumber}</Ltr>
                      <span className="block text-xs text-fg-muted">{formatDate(row.createdAt, locale)}</span>
                    </>
                  ),
                },
                { header: t('total'), cell: (row) => <bdi>{formatToman(row.totalToman, locale)}</bdi> },
                { header: t('credit'), cell: (row) => <bdi>{formatUsd(row.creditUsd, locale)}</bdi> },
                {
                  header: t('status'),
                  cell: (row) => (
                    <>
                      <PaymentStatusBadge status={row.status} />
                      {row.rejectionReason && <span className="block text-xs text-danger">{row.rejectionReason}</span>}
                    </>
                  ),
                },
              ]}
              actions={(row) => (
                <Link href={`/billing/invoice/${row.id}`} className={buttonVariants({ variant: 'link', size: 'sm' })}>
                  {row.status === 'REQUESTED' ? t('pay') : t('view')}
                </Link>
              )}
            />
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
              label={common('loadMore')}
            />
          </>
        )
      }
    </QueryState>
  );
}

// Transactions and payments are limited to workspace admins by the API; members see usage.
function Lots({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.lots');
  const label = useEnumLabel();
  const locale = useUiLocale();
  const lots = useQuery({
    queryKey: ['ws', workspaceId, 'lots'],
    queryFn: () => apiData('/api/billing/lots', z.array(creditLotDtoSchema)),
  });
  return (
    <QueryTable
      query={lots}
      label={t('title')}
      empty={t('empty')}
      rowKey={(l) => l.id}
      columns={[
        { header: t('kind'), cell: (l) => label(l.kind) },
        { header: t('original'), cell: (l) => <Money value={l.originalAmount} locale={locale} precision="cost" /> },
        { header: t('remaining'), cell: (l) => <Money value={l.remaining} locale={locale} precision="cost" /> },
        { header: t('expires'), cell: (l) => (l.expiresAt ? formatDate(l.expiresAt, locale) : t('never')) },
      ]}
    />
  );
}

function Billing({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('billing');
  const locale = useUiLocale();
  // The balance belongs to the workspace: the API serves it to admins only.
  const wallet = useQuery({ queryKey: ['ws', workspaceId, 'wallet'], queryFn: api.wallet, enabled: isAdmin });

  return (
    <>
      <PageHeader
        title={t('title')}
        description={isAdmin ? t('subtitle') : t('memberSubtitle')}
        actions={isAdmin ? <TopUpDialog workspaceId={workspaceId} tomanPerUsd={wallet.data?.tomanPerUsd} /> : undefined}
      />
      <div className="grid grid-cols-1 gap-4">
        <AllowanceCard workspaceId={workspaceId} />
        {!isAdmin && <MyBudget workspaceId={workspaceId} />}
        <HeldCredit workspaceId={workspaceId} />
        {isAdmin && (
        <Card>
          <QueryState query={wallet} rows={2}>
            {(data) => (
              <dl className="grid gap-4 p-4 sm:grid-cols-3">
                <div>
                  <dt className="text-xs text-fg-muted">{t('available')}</dt>
                  <dd className="text-2xl font-semibold">
                    <Money value={data.available} locale={locale} tomanPerUsd={data.tomanPerUsd} />
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-fg-muted">{t('reserved')}</dt>
                  <dd className="text-2xl font-semibold">
                    <Money value={data.reserved} locale={locale} precision="cost" />
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-fg-muted">{t('rate')}</dt>
                  <dd className="text-lg font-medium">
                    <bdi>{formatToman(data.tomanPerUsd, locale)}</bdi>
                  </dd>
                </div>
              </dl>
            )}
          </QueryState>
        </Card>
        )}
        {isAdmin && <VolumeDiscountCard workspaceId={workspaceId} />}
        <Card>
          <Tabs defaultValue={isAdmin ? 'transactions' : 'reports'}>
            <TabsList className="px-2">
              {isAdmin && <TabsTrigger value="transactions">{t('transactions.title')}</TabsTrigger>}
              <TabsTrigger value="reports">{isAdmin ? t('reports.title') : t('reports.myUsage')}</TabsTrigger>
              <TabsTrigger value="usage">{t('usage.title')}</TabsTrigger>
              {isAdmin && <TabsTrigger value="payments">{t('payments.title')}</TabsTrigger>}
              {isAdmin && <TabsTrigger value="budgets">{t('budgets.title')}</TabsTrigger>}
              {isAdmin && <TabsTrigger value="subscriptions">{t('subscriptions.title')}</TabsTrigger>}
              {isAdmin && <TabsTrigger value="lots">{t('lots.title')}</TabsTrigger>}
            </TabsList>
            <TabsContent value="transactions">
              <ExportLink kind="transactions" />
              <Transactions workspaceId={workspaceId} />
            </TabsContent>
            <TabsContent value="reports">
              <Reports workspaceId={workspaceId} isAdmin={isAdmin} />
            </TabsContent>
            <TabsContent value="usage">
              {isAdmin && <ExportLink kind="usage" />}
              <Usage workspaceId={workspaceId} />
            </TabsContent>
            <TabsContent value="payments">
              <ExportLink kind="payments" />
              <Payments workspaceId={workspaceId} />
            </TabsContent>
            <TabsContent value="budgets">
              <Budgets workspaceId={workspaceId} />
            </TabsContent>
            <TabsContent value="subscriptions">
              <Subscriptions workspaceId={workspaceId} />
            </TabsContent>
            <TabsContent value="lots">
              <Lots workspaceId={workspaceId} />
            </TabsContent>
          </Tabs>
        </Card>
      </div>
    </>
  );
}

export function BillingScreen() {
  return <RequireWorkspace>{(ws) => <Billing workspaceId={ws.id} isAdmin={ws.isAdmin} />}</RequireWorkspace>;
}
