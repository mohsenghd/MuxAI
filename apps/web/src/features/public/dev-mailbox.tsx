'use client';

import { devMailDtoSchema } from '@muxai/contracts';
import { Card, CopyButton, formatDateTime, Ltr, toast } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { PagedTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { useEnumLabel } from '@/components/status';
import { apiPage } from '@/lib/api/client';
import { useMe } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';

/** Demo mode only: MuxAI sends no email, so the links are listed here. */
export function DevMailbox() {
  const t = useTranslations('public.mailbox');
  const common = useTranslations('common');
  const label = useEnumLabel();
  const locale = useUiLocale();
  const me = useMe();
  if (me.data && me.data.mode !== 'demo') return <PageHeader title={t('title')} description={t('demoOnly')} />;
  return (
    <>
      <PageHeader title={t('title')} description={t('subtitle')} />
      <Card>
        <PagedTable
          queryKey={['mailbox']}
          fetchPage={(cursor) => apiPage('/api/dev/mailbox', devMailDtoSchema, { cursor })}
          label={t('title')}
          empty={t('empty')}
          rowKey={(m) => m.id}
          columns={[
            { header: t('to'), cell: (m) => <Ltr>{m.to}</Ltr> },
            { header: t('kind'), cell: (m) => label(m.kind) },
            { header: t('time'), cell: (m) => formatDateTime(m.createdAt, locale) },
            { header: t('link'), cell: (m) => <Ltr className="text-xs break-all">{m.link}</Ltr> },
          ]}
          actions={(m) => (
            <CopyButton value={m.link} label={common('copy')} copiedLabel={common('copied')} onFailure={() => toast.error(common('copyFailed'))} />
          )}
        />
      </Card>
    </>
  );
}
