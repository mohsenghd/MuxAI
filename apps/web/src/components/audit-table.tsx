'use client';

import { auditEntryDtoSchema, type AuditEntryDto } from '@muxai/contracts';
import { formatDateTime, Ltr } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { PagedTable } from './data-table.tsx';
import { useEnumLabel } from './status.tsx';

export function AuditTable({ path, queryKey }: { path: string; queryKey: readonly unknown[] }) {
  const t = useTranslations('common.audit');
  const locale = useUiLocale();
  const label = useEnumLabel();
  return (
    <PagedTable<AuditEntryDto>
      label={t('title')}
      queryKey={queryKey}
      fetchPage={(cursor) => apiPage(path, auditEntryDtoSchema, { cursor })}
      rowKey={(row) => row.id}
      empty={t('empty')}
      columns={[
        { header: t('time'), cell: (row) => formatDateTime(row.occurredAt, locale) },
        {
          header: t('action'),
          cell: (row) => {
            // Message keys cannot hold dots; an action without a label shows its code.
            const key = `actions.${row.action.replaceAll('.', '_')}`;
            return (
              <>
                {t.has(key) && <span className="block">{t(key)}</span>}
                <Ltr className="text-xs">{row.action}</Ltr>
              </>
            );
          },
        },
        { header: t('actor'), cell: (row) => <bdi>{row.actor.name ?? label(row.actor.type)}</bdi> },
        {
          header: t('target'),
          cell: (row) => <Ltr className="text-xs break-all">{`${row.targetType} ${row.targetId ?? ''}`}</Ltr>,
        },
      ]}
    />
  );
}
