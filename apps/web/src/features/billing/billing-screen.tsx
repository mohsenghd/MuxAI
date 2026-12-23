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
  Table,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Td,
  Th,
} from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Receipt, Wallet } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { api } from '@/lib/api/endpoints';
import { usePagedList } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';
import { PaymentStatusBadge } from './status.tsx';
import { TopUpDialog } from './top-up-dialog.tsx';
import { UsageTable } from './usage-table.tsx';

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
            <Table label={t('title')}>
              <thead>
                <tr>
                  <Th>{t('time')}</Th>
                  <Th>{t('type')}</Th>
                  <Th>{t('availableDelta')}</Th>
                  <Th>{t('reservedDelta')}</Th>
                  <Th>{t('original')}</Th>
                  <Th>{t('reference')}</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <Td>{formatDateTime(row.createdAt, locale)}</Td>
                    <Td>
                      {t(`types.${row.type}`)}
                      {row.note && <span className="block text-xs text-fg-muted">{row.note}</span>}
                    </Td>
                    <Td>
                      <Money value={row.availableDelta} locale={locale} precision="cost" signed />
                    </Td>
                    <Td>
                      <Money value={row.reservedDelta} locale={locale} precision="cost" signed />
                    </Td>
                    <Td className="tabular-nums">
                      {row.original ? (
                        <bdi>
                          {row.original.currency === 'TOMAN'
                            ? formatToman(row.original.amount, locale)
                            : `${formatInteger(row.original.amount, locale)} ${row.original.currency}`}
                        </bdi>
                      ) : (
                        '—'
                      )}
                    </Td>
                    <Td>
                      <Ltr className="text-xs text-fg-muted">{row.externalReference ?? row.relatedRequestId ?? row.id}</Ltr>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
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
            <Table label={t('title')}>
              <thead>
                <tr>
                  <Th>{t('invoice')}</Th>
                  <Th>{t('date')}</Th>
                  <Th>{t('total')}</Th>
                  <Th>{t('credit')}</Th>
                  <Th>{t('status')}</Th>
                  <Th>
                    <span className="sr-only">{common('actions')}</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <Td>
                      <Ltr>{row.invoiceNumber}</Ltr>
                    </Td>
                    <Td>{formatDate(row.createdAt, locale)}</Td>
                    <Td>
                      <bdi>{formatToman(row.totalToman, locale)}</bdi>
                    </Td>
                    <Td>
                      <bdi>{formatUsd(row.creditUsd, locale)}</bdi>
                    </Td>
                    <Td>
                      <PaymentStatusBadge status={row.status} />
                      {row.rejectionReason && (
                        <span className="block text-xs text-danger">{row.rejectionReason}</span>
                      )}
                    </Td>
                    <Td className="bg-surface sm:sticky sm:end-0 text-end">
                      <Link href={`/billing/invoice/${row.id}`} className={buttonVariants({ variant: 'link', size: 'sm' })}>
                        {row.status === 'REQUESTED' ? t('pay') : t('view')}
                      </Link>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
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
function Billing({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('billing');
  const locale = useUiLocale();
  const wallet = useQuery({ queryKey: ['ws', workspaceId, 'wallet'], queryFn: api.wallet });

  return (
    <>
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={isAdmin ? <TopUpDialog workspaceId={workspaceId} tomanPerUsd={wallet.data?.tomanPerUsd} /> : undefined}
      />
      <div className="grid grid-cols-1 gap-4">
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
        <Card>
          <Tabs defaultValue={isAdmin ? 'transactions' : 'usage'}>
            <TabsList className="px-2">
              {isAdmin && <TabsTrigger value="transactions">{t('transactions.title')}</TabsTrigger>}
              <TabsTrigger value="usage">{t('usage.title')}</TabsTrigger>
              {isAdmin && <TabsTrigger value="payments">{t('payments.title')}</TabsTrigger>}
            </TabsList>
            <TabsContent value="transactions">
              <Transactions workspaceId={workspaceId} />
            </TabsContent>
            <TabsContent value="usage">
              <Usage workspaceId={workspaceId} />
            </TabsContent>
            <TabsContent value="payments">
              <Payments workspaceId={workspaceId} />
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
