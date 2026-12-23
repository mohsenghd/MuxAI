'use client';

import {
  createQuotaGroupSchema,
  supplyQuotaGroupSchema,
  updateQuotaGroupSchema,
  type SupplyQuotaGroupDto,
} from '@muxai/contracts';
import { Card, CardHeader, formatInteger } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, integer, text, type FieldDef, type Values } from '@/components/action-dialog';
import { QueryTable } from '@/components/data-table';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { ViewDialog } from '@/components/view-dialog';
import { QuotaDefinitions } from './quota-admin.tsx';
import { BASE, options, orNull, seg } from './shared.tsx';

function GroupDialog({ agreementId, groups, group }: { agreementId: string; groups: SupplyQuotaGroupDto[]; group?: SupplyQuotaGroupDto }) {
  const t = useTranslations('supply.quotaGroups');
  const tc = useTranslations('supply.common');
  const fields: FieldDef[] = [
    { name: 'name', label: t('name') },
    { name: 'parentGroupId', label: t('parent'), type: 'select', options: [{ value: '', label: tc('none') }, ...options(groups.filter((g) => g.id !== group?.id), (g) => g.id, (g) => g.name)] },
    { name: 'maxConcurrency', label: t('maxConcurrency'), type: 'number', hint: tc('emptyUnlimited') },
    { name: 'notes', label: tc('notes'), type: 'textarea' },
  ];
  const toBody = (v: Values) => ({
    ...(group ? {} : { agreementId }),
    name: text(v, 'name'),
    parentGroupId: orNull(v, 'parentGroupId'),
    maxConcurrency: integer(v, 'maxConcurrency'),
    notes: orNull(v, 'notes'),
  });
  return (
    <ActionDialog
      testId="quota-group"
      trigger={group ? tc('edit') : t('create')}
      triggerProps={{ size: 'sm', variant: group ? 'secondary' : 'primary' }}
      title={group ? t('edit') : t('create')}
      fields={fields}
      initial={group ? { name: group.name, parentGroupId: group.parentGroupId ?? '', maxConcurrency: group.maxConcurrency?.toString() ?? '', notes: group.notes ?? '' } : undefined}
      toBody={toBody}
      schema={group ? updateQuotaGroupSchema : createQuotaGroupSchema}
      submit={(body) =>
        apiData(group ? `${BASE}/quota-groups/${seg(group.id)}` : `${BASE}/quota-groups`, supplyQuotaGroupSchema, { method: group ? 'PATCH' : 'POST', body })
      }
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

/** A limit several subscriptions of one agreement share. */
export function QuotaGroups({ agreementId }: { agreementId: string }) {
  const t = useTranslations('supply.quotaGroups');
  const locale = useUiLocale();
  const query = useQuery({
    queryKey: ['admin', 'supply', 'quota-groups', agreementId],
    queryFn: () => apiData(`${BASE}/quota-groups?agreementId=${seg(agreementId)}`, z.array(supplyQuotaGroupSchema)),
  });
  const groups = query.data ?? [];
  return (
    <Card>
      <CardHeader title={t('title')} description={t('subtitle')} actions={<GroupDialog agreementId={agreementId} groups={groups} />} />
      <QueryTable<SupplyQuotaGroupDto>
        label={t('title')}
        query={query}
        empty={t('empty')}
        rowKey={(g) => g.id}
        columns={[
          { header: t('name'), cell: (g) => <bdi>{g.name}</bdi> },
          { header: t('parent'), cell: (g) => <bdi>{groups.find((p) => p.id === g.parentGroupId)?.name ?? '—'}</bdi> },
          { header: t('maxConcurrency'), cell: (g) => (g.maxConcurrency === null ? '—' : formatInteger(g.maxConcurrency, locale)) },
          { header: t('accounts'), cell: (g) => formatInteger(g.accountCount, locale) },
        ]}
        actions={(g) => (
          <>
            <GroupDialog agreementId={agreementId} groups={groups} group={g} />
            <ViewDialog trigger={t('quotas')} title={`${t('quotas')} — ${g.name}`}>
              <QuotaDefinitions scope="QUOTA_GROUP" scopeId={g.id} />
            </ViewDialog>
          </>
        )}
      />
    </Card>
  );
}
