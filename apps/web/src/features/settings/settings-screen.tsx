'use client';

import {
  changePasswordRequestSchema,
  meResponseSchema,
  sessionDtoSchema,
  updateProfileRequestSchema,
  updateWorkspaceRequestSchema,
  workspaceDtoSchema,
} from '@muxai/contracts';
import { Badge, Card, CardBody, CardHeader, formatDateTime, Ltr } from '@muxai/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { AuditTable } from '@/components/audit-table';
import { DeletionCard } from './deletion-card.tsx';
import { SecondFactorCard } from './second-factor-card.tsx';
import { RateLimits } from '@/components/rate-limits';
import { ActionDialog, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { QueryTable } from '@/components/data-table';
import { LanguageSwitcher } from '@/components/language-switcher';
import { PageHeader, QueryState } from '@/components/page';
import { useEnumLabel } from '@/components/status';
import { apiData } from '@/lib/api/client';
import { ME_KEY, useActiveWorkspace, useMe } from '@/lib/api/queries';
import { useModels } from '@/lib/api/options';
import { useUiLocale } from '@/lib/locale';

function WorkspaceCard({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('settings');
  const models = useModels(workspaceId);
  const workspace = useQuery({
    queryKey: ['ws', workspaceId, 'workspace'],
    queryFn: () => apiData('/api/workspaces/current', workspaceDtoSchema),
  });
  return (
    <Card>
      <CardHeader title={t('workspace')} />
      <QueryState query={workspace}>
        {(w) => (
          <CardBody className="grid gap-2">
            <p className="font-medium">{w.name}</p>
            {w.resellerName && <p className="text-fg-muted">{t('boughtThrough', { name: w.resellerName })}</p>}
            <p className="text-fg-muted">
              {t('allowedModels')}: {w.allowedModels === null ? t('allModels') : <Ltr>{w.allowedModels.join(', ') || '—'}</Ltr>}
            </p>
            <div>
              <ActionDialog
                trigger={t('editWorkspace')}
                triggerProps={{ variant: 'secondary', size: 'sm' }}
                title={t('editWorkspace')}
                submitLabel={t('save')}
                success={t('saved')}
                initial={{ name: w.name, restrict: w.allowedModels !== null, allowedModels: w.allowedModels ?? [] }}
                fields={[
                  { name: 'name', label: t('workspaceName') },
                  { name: 'restrict', label: t('restrictModels'), type: 'checkbox' },
                  {
                    name: 'allowedModels',
                    label: t('allowedModels'),
                    type: 'multi',
                    options: (models.data ?? []).map((m) => ({ value: m.id, label: m.id })),
                    visible: (v) => v.restrict === true,
                  },
                ]}
                toBody={(v) => ({ name: text(v, 'name'), allowedModels: v.restrict ? v.allowedModels : null })}
                schema={updateWorkspaceRequestSchema}
                submit={(body) => apiData('/api/workspaces/current', workspaceDtoSchema, { method: 'PATCH', body })}
              />
            </div>
          </CardBody>
        )}
      </QueryState>
    </Card>
  );
}

function Sessions() {
  const t = useTranslations('settings');
  const locale = useUiLocale();
  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () => apiData('/api/me/sessions', z.array(sessionDtoSchema)),
  });
  return (
    <Card>
      <CardHeader
        title={t('sessions')}
        actions={
          <ConfirmButton
            label={t('revokeOthers')}
            title={t('revokeOthers')}
            description={t('revokeOthersBody')}
            success={t('sessionsEnded')}
            action={() =>
              apiData('/api/me/sessions/revoke-others', z.object({ revoked: z.number() }), { method: 'POST' })
            }
          />
        }
      />
      <QueryTable
        query={sessions}
        label={t('sessions')}
        empty={t('noSessions')}
        rowKey={(s) => s.id}
        columns={[
          {
            header: t('device'),
            cell: (s) => (
              <>
                <Ltr className="text-xs break-all">{s.userAgent ?? '—'}</Ltr>
                {s.current && <Badge tone="accent" className="ms-2">{t('current')}</Badge>}
              </>
            ),
          },
          { header: 'IP', cell: (s) => <Ltr>{s.ip ?? '—'}</Ltr> },
          { header: t('lastSeen'), cell: (s) => formatDateTime(s.lastSeenAt, locale) },
          { header: t('expires'), cell: (s) => formatDateTime(s.expiresAt, locale) },
        ]}
        actions={(s) =>
          s.current ? null : (
            <ConfirmButton
              label={t('endSession')}
              title={t('endSession')}
              description={t('endSessionBody')}
              success={t('sessionsEnded')}
              action={() => apiData(`/api/me/sessions/${s.id}/revoke`, z.unknown(), { method: 'POST' })}
            />
          )
        }
      />
    </Card>
  );
}

export function SettingsScreen() {
  const t = useTranslations('settings');
  const enumLabel = useEnumLabel();
  const client = useQueryClient();
  const workspace = useActiveWorkspace();
  const { data: me } = useMe();
  if (!me) return null;
  return (
    <>
      <PageHeader title={t('title')} />
      <div className="grid max-w-3xl grid-cols-1 gap-4">
        <Card>
          <CardHeader title={t('account')} />
          <CardBody className="grid gap-3">
            <dl className="grid gap-2 sm:grid-cols-[10rem_1fr]">
              <dt className="text-fg-muted">{t('name')}</dt>
              <dd>{me.user.name}</dd>
              <dt className="text-fg-muted">{t('email')}</dt>
              <dd>
                <bdi dir="ltr">{me.user.email}</bdi>
              </dd>
              <dt className="text-fg-muted">{t('workspaces')}</dt>
              <dd className="grid gap-1">
                {me.memberships.map((m) => (
                  <span key={m.workspaceId}>
                    {m.workspaceName} <Badge>{enumLabel(m.role)}</Badge>
                  </span>
                ))}
              </dd>
            </dl>
            <div className="flex flex-wrap gap-2">
              <ActionDialog
                trigger={t('editProfile')}
                triggerProps={{ variant: 'secondary', size: 'sm' }}
                title={t('editProfile')}
                submitLabel={t('save')}
                success={t('saved')}
                initial={{ name: me.user.name }}
                fields={[{ name: 'name', label: t('name') }]}
                toBody={(v) => ({ name: text(v, 'name') })}
                schema={updateProfileRequestSchema}
                submit={(body) => apiData('/api/me', meResponseSchema, { method: 'PATCH', body })}
                onDone={(next) => client.setQueryData(ME_KEY, next)}
              />
              <ActionDialog
                trigger={t('changePassword')}
                triggerProps={{ variant: 'secondary', size: 'sm' }}
                title={t('changePassword')}
                description={t('passwordEndsSessions')}
                submitLabel={t('changePassword')}
                success={t('passwordChanged')}
                fields={[
                  { name: 'currentPassword', label: t('currentPassword'), type: 'password' },
                  { name: 'newPassword', label: t('newPassword'), type: 'password', hint: t('passwordRule') },
                ]}
                toBody={(v) => ({ currentPassword: v.currentPassword, newPassword: v.newPassword })}
                schema={changePasswordRequestSchema}
                submit={(body) => apiData('/api/me/password', z.unknown(), { method: 'POST', body })}
              />
            </div>
          </CardBody>
        </Card>
        {workspace?.role === 'ADMIN' && (
          <div key={workspace.workspaceId} className="grid grid-cols-1 gap-4">
            <WorkspaceCard workspaceId={workspace.workspaceId} />
            <RateLimits admin={false} />
            <Card>
              <CardHeader title={t('audit')} />
              <AuditTable path="/api/workspaces/current/audit" queryKey={['ws', workspace.workspaceId, 'audit']} />
            </Card>
            <DeletionCard workspaceId={workspace.workspaceId} />
          </div>
        )}
        <SecondFactorCard />
        <Sessions />
        <Card>
          <CardHeader title={t('language')} description={t('languageHint')} actions={<LanguageSwitcher />} />
        </Card>
      </div>
    </>
  );
}
