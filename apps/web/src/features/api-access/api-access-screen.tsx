'use client';

import {
  apiKeyDtoSchema,
  createdApiKeyDtoSchema,
  limitStatusDtoSchema,
  updateApiKeyRequestSchema,
  type ApiKeyDto,
} from '@muxai/contracts';
import { Badge, Card, CardHeader, EmptyState, formatDate, formatDateTime, formatInteger, Ltr, Money, formatPercent } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, digits, isoOrNull, money, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { QueryTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { SecretBox } from '@/components/secret-box';
import { Status } from '@/components/status';
import { apiData } from '@/lib/api/client';
import { useMembers, useModels } from '@/lib/api/options';
import { useUiLocale } from '@/lib/locale';
import { CreateKeyDialog } from './create-key-dialog.tsx';
import { HowToCall } from './how-to-call.tsx';

const BASE = '/api/workspaces/current/api-keys';

/** A date input shows the local calendar day. */
function localDay(iso: string): string {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** "25.500000000" -> "25.5" for editing. */
const trimMoney = (value: string) => value.replace(/\.?0+$/, '');

export function EditKey({ apiKey, workspaceId, isAdmin }: { apiKey: ApiKeyDto; workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('api');
  const models = useModels(workspaceId);
  const members = useMembers(workspaceId, isAdmin);
  const initial = {
    name: apiKey.name,
    expiresOn: apiKey.expiresAt ? localDay(apiKey.expiresAt) : '',
    spendingLimit: apiKey.spendingLimit ? trimMoney(apiKey.spendingLimit) : '',
    ownerUserId: apiKey.ownerUserId ?? '',
    restrict: apiKey.allowedModels !== null,
    allowedModels: apiKey.allowedModels ?? [],
  };
  return (
    <ActionDialog
      trigger={t('edit')}
      triggerProps={{ variant: 'secondary', size: 'sm', 'aria-label': t('editNamed', { name: apiKey.name }) }}
      title={t('editNamed', { name: apiKey.name })}
      submitLabel={t('save')}
      success={t('saved')}
      initial={initial}
      fields={[
        { name: 'name', label: t('name') },
        { name: 'expiresOn', label: t('expiryOptional'), type: 'date', hint: t('expiryHint') },
        { name: 'spendingLimit', label: t('limitOptional'), type: 'money', hint: t('limitHint') },
        ...(isAdmin
          ? [
              {
                name: 'ownerUserId',
                label: t('owner'),
                type: 'select' as const,
                hint: t('ownerHint'),
                options: [
                  { value: '', label: t('serviceKey') },
                  ...(members.data ?? []).map((m) => ({ value: m.userId, label: `${m.name} (${m.email})` })),
                ],
              },
            ]
          : []),
        { name: 'restrict', label: t('restrictModels'), type: 'checkbox' },
        {
          name: 'allowedModels',
          label: t('models'),
          type: 'multi',
          options: (models.data ?? []).map((m) => ({ value: m.id, label: m.id })),
          visible: (v) => v.restrict === true,
        },
      ]}
      // Only changed fields are sent, so an untouched past expiry is never resubmitted.
      toBody={(v) => ({
        name: text(v, 'name'),
        ...(text(v, 'expiresOn') !== initial.expiresOn && { expiresAt: isoOrNull(v, 'expiresOn') }),
        ...(digits(v, 'spendingLimit') !== initial.spendingLimit && {
          spendingLimit: digits(v, 'spendingLimit') ? money(v, 'spendingLimit') : null,
        }),
        ...(isAdmin && text(v, 'ownerUserId') !== initial.ownerUserId && { ownerUserId: text(v, 'ownerUserId') || null }),
        allowedModels: v.restrict ? (v.allowedModels as string[]) : null,
      })}
      changesOnly
      schema={updateApiKeyRequestSchema}
      submit={(body) => apiData(`${BASE}/${apiKey.id}`, apiKeyDtoSchema, { method: 'PATCH', body })}
    />
  );
}

function Keys({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('api');
  const locale = useUiLocale();
  const members = useMembers(workspaceId, isAdmin);
  const keys = useQuery({
    queryKey: ['ws', workspaceId, 'api-keys'],
    queryFn: () => apiData(BASE, z.array(apiKeyDtoSchema)),
  });
  const owner = (id: string | null) =>
    id === null ? t('serviceKey') : (members.data?.find((m) => m.userId === id)?.name ?? t('member'));

  return (
    <Card>
      <QueryTable
        query={keys}
        label={t('keys')}
        empty={t('emptyTitle')}
        emptyBody={t('emptyBody')}
        rowKey={(k) => k.id}
        testId="api-keys-table"
        columns={[
          {
            header: t('name'),
            cell: (k) => (
              <>
                <span className="font-medium break-words">{k.name}</span>
                <Ltr className="block text-xs text-fg-muted">{k.prefix}</Ltr>
                {isAdmin && <span className="block text-xs text-fg-muted">{owner(k.ownerUserId)}</span>}
              </>
            ),
          },
          { header: t('status'), cell: (k) => <Status value={k.status} /> },
          {
            header: t('dates'),
            cell: (k) => (
              <span className="text-xs">
                <span className="block">
                  {t('createdAt')}: {formatDate(k.createdAt, locale)}
                </span>
                {k.rotatedAt && <span className="block">{t('rotatedOn', { date: formatDate(k.rotatedAt, locale) })}</span>}
                <span className="block">
                  {t('expiresAt')}: {k.expiresAt ? formatDate(k.expiresAt, locale) : t('never')}
                </span>
                <span className="block">
                  {t('lastUsed')}: {k.lastUsedAt ? formatDateTime(k.lastUsedAt, locale) : t('notUsed')}
                </span>
              </span>
            ),
          },
          {
            header: t('limits'),
            cell: (k) => (
              <span className="text-xs">
                <span className="block">
                  {t('limit')}: {k.spendingLimit ? <Money value={k.spendingLimit} locale={locale} precision="cost" /> : t('noLimit')}
                </span>
                <span className="block">
                  {t('models')}: {k.allowedModels ? <Ltr className="break-all">{k.allowedModels.join(', ')}</Ltr> : t('allModels')}
                </span>
              </span>
            ),
          },
        ]}
        actions={(k) =>
          k.status === 'REVOKED' ? null : (
            <>
              {k.status === 'ACTIVE' && (
                <>
                  <EditKey apiKey={k} workspaceId={workspaceId} isAdmin={isAdmin} />
                  <ActionDialog
                    trigger={t('rotate')}
                    triggerProps={{ variant: 'secondary', size: 'sm', 'aria-label': t('rotateNamed', { name: k.name }) }}
                    title={t('rotateNamed', { name: k.name })}
                    description={t('rotateBody')}
                    submitLabel={t('rotate')}
                    danger
                    fields={[]}
                    toBody={() => undefined}
                    submit={() => apiData(`${BASE}/${k.id}/rotate`, createdApiKeyDtoSchema, { method: 'POST' })}
                    result={(r) => <SecretBox value={r.secret} warning={t('secretWarning')} />}
                  />
                </>
              )}
              <ConfirmButton
                label={t('revoke')}
                title={t('revokeTitle')}
                description={t('revokeBody', { name: k.name })}
                confirmLabel={t('revokeConfirm')}
                success={t('revoked')}
                buttonProps={{ variant: 'ghost', className: 'text-danger', 'aria-label': t('revokeNamed', { name: k.name }) }}
                action={() => apiData(`${BASE}/${k.id}/revoke`, apiKeyDtoSchema, { method: 'POST' })}
              />
            </>
          )
        }
      />
    </Card>
  );
}

function MyLimits({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('common.limits');
  const locale = useUiLocale();
  const limits = useQuery({
    queryKey: ['ws', workspaceId, 'limit-status'],
    queryFn: () => apiData('/api/limits', z.array(limitStatusDtoSchema)),
  });
  const n = (value: number) => formatInteger(value, locale);
  return (
    <Card>
      <CardHeader title={t('mine')} description={t('mineHint')} />
      <QueryTable
        query={limits}
        label={t('mine')}
        empty={t('noneApply')}
        rowKey={(l) => `${l.scope}:${l.targetId}:${l.window}:${l.metric}`}
        columns={[
          { header: t('scope'), cell: (l) => t(`scopes.${l.scope}`) },
          { header: t('window'), cell: (l) => t(`windows.${l.window}`) },
          { header: t('metric'), cell: (l) => t(l.metric) },
          { header: t('used'), cell: (l) => <bdi>{`${n(l.current)} / ${n(l.limit)}`}</bdi> },
          {
            header: t('percent'),
            cell: (l) => <Badge tone={l.warning === 100 ? 'danger' : l.warning ? 'warning' : 'neutral'}>{formatPercent(l.percent * 100, locale)}</Badge>,
          },
        ]}
      />
    </Card>
  );
}

export function ApiAccessScreen() {
  const t = useTranslations('api');
  return (
    <RequireWorkspace>
      {(ws) => (
        <>
          <PageHeader
            title={t('title')}
            description={t('subtitle')}
            actions={ws.isAdmin ? <CreateKeyDialog workspaceId={ws.id} isAdmin={ws.isAdmin} /> : undefined}
          />
          <div className="grid grid-cols-1 gap-4">
            {ws.isAdmin ? (
              <Keys workspaceId={ws.id} isAdmin={ws.isAdmin} />
            ) : (
              <Card>
                <EmptyState title={t('adminOnlyTitle')} description={t('adminOnlyBody')} />
              </Card>
            )}
            <MyLimits workspaceId={ws.id} />
            <HowToCall workspaceId={ws.id} />
          </div>
        </>
      )}
    </RequireWorkspace>
  );
}
