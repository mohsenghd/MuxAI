'use client';

import type { SupplyConnectionDto } from '@muxai/contracts';
import { Badge, buttonVariants, Card, formatInteger, LoadMore } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { DataTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { usePagedList } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';
import { Absent, fetchConnections, Note } from './connection-common.tsx';
import { seg } from './shared.tsx';

function Connections() {
  const t = useTranslations('supply-connections.list');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const list = usePagedList<SupplyConnectionDto>(['admin', 'supply', 'connections'], fetchConnections);
  return (
    <>
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <Link className={buttonVariants({ size: 'sm' })} href="/admin/supply/connections/new">
            {t('add')}
          </Link>
        }
      />
      <Note>
        {t('sections')}{' '}
        <Link className="underline" href="/admin/providers">
          {t('toProviders')}
        </Link>
      </Note>
      {list.error ? (
        <Absent error={list.error} retry={() => void list.refetch()} />
      ) : (
        <Card>
          <DataTable<SupplyConnectionDto>
            label={t('title')}
            rows={list.rows ?? []}
            empty={list.rows ? t('empty') : common('loading')}
            emptyBody={list.rows ? t('emptyBody') : undefined}
            rowKey={(c) => c.id}
            columns={[
              { header: t('name'), cell: (c) => <bdi>{c.name}</bdi> },
              { header: t('product'), cell: (c) => <bdi>{c.profile.label?.[locale === 'fa' ? 'fa' : 'en'] ?? c.profile.id}</bdi> },
              { header: t('agreement'), cell: (c) => <bdi>{c.agreementName}</bdi> },
              { header: t('state'), cell: (c) => <Badge tone={c.enabled ? 'success' : 'neutral'}>{c.enabled ? t('on') : t('off')}</Badge> },
              { header: t('accounts'), cell: (c) => formatInteger(c.accountCount, locale) },
            ]}
            actions={(c) => (
              <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href={`/admin/supply/connections/${seg(c.id)}`}>
                {t('open')}
              </Link>
            )}
          />
          <LoadMore hasMore={list.hasNextPage} loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()} label={common('loadMore')} />
        </Card>
      )}
    </>
  );
}

export function ConnectionsScreen() {
  return (
    <RequireOperator>
      <Connections />
    </RequireOperator>
  );
}
