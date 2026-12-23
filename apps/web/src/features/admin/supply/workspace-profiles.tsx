'use client';

import {
  DEDICATED_MODES,
  setWorkspaceProfileSchema,
  supplyWorkspaceProfileSchema,
  type SupplyWorkspaceProfileDto,
} from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatDateTime, formatList, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ActionDialog, text } from '@/components/action-dialog';
import { PagedTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, list, orNull, seg, useValueLabel, useWorkspaces } from './shared.tsx';

function EditProfile({ profile, label: trigger }: { profile: SupplyWorkspaceProfileDto; label: string }) {
  const t = useTranslations('supply.profiles');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  return (
    <ActionDialog
      testId="profile-edit"
      trigger={trigger}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={t('edit')}
      description={t('editHint')}
      fields={[
        { name: 'segment', label: t('segment'), ltr: true },
        { name: 'dataTags', label: t('dataTags'), hint: tc('commaList'), ltr: true },
        { name: 'dedicatedMode', label: t('mode'), type: 'select', options: DEDICATED_MODES.map((m) => ({ value: m, label: label(m) })) },
      ]}
      initial={{ segment: profile.segment ?? '', dataTags: profile.dataTags.join(', '), dedicatedMode: profile.dedicatedMode }}
      toBody={(v) => ({ segment: orNull(v, 'segment'), dataTags: list(v, 'dataTags'), dedicatedMode: text(v, 'dedicatedMode') })}
      schema={setWorkspaceProfileSchema}
      submit={(body) => apiData(`${BASE}/workspace-profiles/${seg(profile.workspaceId)}`, supplyWorkspaceProfileSchema, { method: 'PUT', body })}
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

/** The button appears once the current profile is read, so defaults never overwrite it. */
function ChosenProfile({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('supply.profiles');
  const query = useQuery({
    queryKey: ['admin', 'supply', 'profile', workspaceId],
    queryFn: () => apiData(`${BASE}/workspace-profiles/${seg(workspaceId)}`, supplyWorkspaceProfileSchema),
  });
  return <QueryState query={query} rows={1}>{(profile) => <EditProfile profile={profile} label={t('edit')} />}</QueryState>;
}

export function WorkspaceProfiles() {
  const t = useTranslations('supply.profiles');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const workspaces = useWorkspaces();
  const [chosen, setChosen] = useState('');
  return (
    <Card className="mt-4">
      <CardHeader title={t('title')} description={t('subtitle')} />
      <CardBody className="flex flex-wrap items-center gap-2 border-b border-border">
        <Select className="w-auto max-w-full" aria-label={t('workspace')} value={chosen} onChange={(e) => setChosen(e.target.value)}>
          <option value="">{t('choose')}</option>
          {workspaces.data?.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </Select>
        {chosen && <ChosenProfile key={chosen} workspaceId={chosen} />}
      </CardBody>
      <PagedTable<SupplyWorkspaceProfileDto>
        label={t('title')}
        queryKey={['admin', 'supply', 'profiles']}
        fetchPage={(cursor) => apiPage(`${BASE}/workspace-profiles`, supplyWorkspaceProfileSchema, { cursor })}
        empty={t('empty')}
        emptyBody={t('emptyBody')}
        rowKey={(p) => p.workspaceId}
        columns={[
          { header: t('workspace'), cell: (p) => <bdi>{p.workspaceName ?? p.workspaceId}</bdi> },
          { header: t('segment'), cell: (p) => (p.segment ? <bdi>{p.segment}</bdi> : '—') },
          { header: t('dataTags'), cell: (p) => <bdi>{formatList(p.dataTags, locale) || '—'}</bdi> },
          { header: t('mode'), cell: (p) => label(p.dedicatedMode) },
          { header: t('updated'), cell: (p) => (p.updatedAt ? formatDateTime(p.updatedAt, locale) : '—') },
        ]}
        actions={(p) => <EditProfile profile={p} label={tc('edit')} />}
      />
    </Card>
  );
}
