'use client';

import {
  adminCreateRateLimitRuleSchema,
  createRateLimitRuleSchema,
  RATE_LIMIT_WINDOWS,
  rateLimitRuleDtoSchema,
  rateLimitRuleScopeSchema,
  updateRateLimitRuleSchema,
} from '@muxai/contracts';
import { Card, CardHeader, formatInteger, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { ActionDialog, integer, text } from './action-dialog.tsx';
import { ConfirmButton } from './confirm.tsx';
import { QueryTable } from './data-table.tsx';

/** Request and token limits: all workspaces for the operator, one workspace for its admins. */
export function RateLimits({ admin }: { admin: boolean }) {
  const t = useTranslations('common.limits');
  const locale = useUiLocale();
  const base = admin ? '/api/admin/rate-limits' : '/api/workspaces/current/rate-limits';
  const rules = useQuery({
    queryKey: [admin ? 'admin' : 'ws', 'rate-limits'],
    queryFn: () => apiData(base, z.array(rateLimitRuleDtoSchema)),
  });
  const scopeLabel = (scope: string) => t(`scopes.${scope}`);
  const limitFields = [
    { name: 'maxRequests', label: t('maxRequests'), type: 'number' as const },
    { name: 'maxTokens', label: t('maxTokens'), type: 'number' as const },
  ];
  const count = (value: number | null) => (value === null ? '—' : formatInteger(value, locale));

  return (
    <Card>
      <CardHeader
        title={t('title')}
        description={t('hint')}
        actions={
          <ActionDialog
            trigger={t('add')}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={t('add')}
            submitLabel={t('save')}
            success={t('saved')}
            initial={{ scope: 'workspace', window: '1m' }}
            fields={[
              ...(admin ? [{ name: 'workspaceId', label: t('workspaceId'), hint: t('workspaceIdHint'), ltr: true }] : []),
              {
                name: 'scope',
                label: t('scope'),
                type: 'select',
                options: rateLimitRuleScopeSchema.options.map((value) => ({ value, label: scopeLabel(value) })),
              },
              { name: 'targetId', label: t('targetId'), hint: t('targetIdHint'), ltr: true, visible: (v) => v.scope !== 'workspace' },
              {
                name: 'window',
                label: t('window'),
                type: 'select',
                options: RATE_LIMIT_WINDOWS.map((value) => ({ value, label: t(`windows.${value}`) })),
              },
              ...limitFields,
            ]}
            toBody={(v) => ({
              ...(admin ? { workspaceId: text(v, 'workspaceId') || null } : {}),
              scope: v.scope,
              targetId: v.scope === 'workspace' ? null : text(v, 'targetId') || null,
              window: v.window,
              maxRequests: integer(v, 'maxRequests'),
              maxTokens: integer(v, 'maxTokens'),
            })}
            schema={admin ? adminCreateRateLimitRuleSchema : createRateLimitRuleSchema}
            submit={(body) => apiData(base, rateLimitRuleDtoSchema, { method: 'POST', body })}
          />
        }
      />
      <QueryTable
        query={rules}
        label={t('title')}
        empty={t('empty')}
        rowKey={(r) => r.id}
        columns={[
          {
            header: t('scope'),
            cell: (r) => (
              <>
                {scopeLabel(r.scope)}
                {(r.targetName ?? r.targetId) && <bdi className="block text-xs text-fg-muted">{r.targetName ?? r.targetId}</bdi>}
              </>
            ),
          },
          ...(admin
            ? [{ header: t('workspaceId'), cell: (r: z.infer<typeof rateLimitRuleDtoSchema>) => (r.workspaceId ? <Ltr className="text-xs">{r.workspaceId}</Ltr> : t('allWorkspaces')) }]
            : []),
          { header: t('window'), cell: (r) => t(`windows.${r.window}`) },
          { header: t('maxRequests'), cell: (r) => count(r.maxRequests) },
          { header: t('maxTokens'), cell: (r) => count(r.maxTokens) },
          { header: t('state'), cell: (r) => (r.enabled ? t('on') : t('off')) },
        ]}
        actions={(r) =>
          r.editable ? (
            <>
              <ActionDialog
                trigger={t('edit')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={t('edit')}
                submitLabel={t('save')}
                success={t('saved')}
                initial={{ maxRequests: String(r.maxRequests ?? ''), maxTokens: String(r.maxTokens ?? ''), enabled: r.enabled }}
                fields={[...limitFields, { name: 'enabled', label: t('on'), type: 'checkbox' }]}
                toBody={(v) => ({
                  maxRequests: integer(v, 'maxRequests'),
                  maxTokens: integer(v, 'maxTokens'),
                  enabled: v.enabled,
                })}
                schema={updateRateLimitRuleSchema}
                submit={(body) => apiData(`${base}/${r.id}`, rateLimitRuleDtoSchema, { method: 'PATCH', body })}
              />
              <ConfirmButton
                label={t('remove')}
                title={t('remove')}
                description={t('removeBody')}
                success={t('saved')}
                action={() => apiData(`${base}/${r.id}`, z.unknown(), { method: 'DELETE' })}
              />
            </>
          ) : (
            <span className="text-xs text-fg-muted">{t('platformRule')}</span>
          )
        }
      />
    </Card>
  );
}
