'use client';

import {
  confirmWorkspaceDeletionSchema,
  parseNanoUsd,
  workspaceDeletionDtoSchema,
  type WorkspaceDeletionDto,
} from '@muxai/contracts';
import { Card, CardHeader, formatDateTime, formatUsd, Ltr } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { ActionDialog, text } from '@/components/action-dialog';
import { PagedTable } from '@/components/data-table';
import { Status } from '@/components/status';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

export const hasCredit = (credit: WorkspaceDeletionDto['credit']): boolean =>
  !!credit && (parseNanoUsd(credit.available) > 0n || parseNanoUsd(credit.reserved) > 0n);

function DeleteWorkspace({ request }: { request: WorkspaceDeletionDto }) {
  const t = useTranslations('admin.deletions');
  const locale = useUiLocale();
  const credit = request.credit;
  const usd = (value: string) => formatUsd(value, locale, { precision: 'cost' });
  const needsAcknowledgement = hasCredit(credit);
  return (
    <ActionDialog
      testId="delete-workspace"
      trigger={t('delete')}
      triggerProps={{ size: 'sm', variant: 'danger' }}
      title={t('deleteTitle', { name: request.workspaceName })}
      description={
        <>
          {t('irreversible')}
          {credit && (
            <span className="mt-2 block font-medium text-fg" data-testid="deletion-credit">
              {t('credit', { available: usd(credit.available), reserved: usd(credit.reserved) })}
            </span>
          )}
          {needsAcknowledgement && <span className="mt-1 block text-fg">{t('notRefunded')}</span>}
        </>
      }
      submitLabel={t('delete')}
      danger
      success={t('deleted')}
      fields={[
        {
          name: 'confirmName',
          label: t('confirmName', { name: request.workspaceName }),
          invalidMessage: t('nameMismatch'),
        },
        ...(needsAcknowledgement
          ? [
              {
                name: 'acknowledgeCredit',
                label: t('acknowledge'),
                type: 'checkbox' as const,
                invalidMessage: t('acknowledgeRequired'),
              },
            ]
          : []),
      ]}
      toBody={(v) => ({ confirmName: text(v, 'confirmName'), acknowledgeCredit: v.acknowledgeCredit === true })}
      // The request is not sent until the name matches and the remaining credit is acknowledged.
      schema={confirmWorkspaceDeletionSchema
        .refine((b) => b.confirmName === request.workspaceName, { path: ['confirmName'] })
        .refine((b) => !needsAcknowledgement || b.acknowledgeCredit, { path: ['acknowledgeCredit'] })}
      submit={(body) =>
        apiData(`/api/admin/workspaces/${encodeURIComponent(request.workspaceId)}/delete`, workspaceDeletionDtoSchema, {
          method: 'POST',
          body,
        })
      }
    />
  );
}

export function DeletionRequests() {
  const t = useTranslations('admin.deletions');
  const locale = useUiLocale();
  const usd = (value: string) => <bdi>{formatUsd(value, locale, { precision: 'cost' })}</bdi>;
  return (
    <Card>
      <CardHeader title={t('title')} description={t('hint')} />
      <PagedTable<WorkspaceDeletionDto>
        testId="deletion-requests-table"
        label={t('title')}
        queryKey={['admin', 'deletion-requests']}
        fetchPage={(cursor) => apiPage('/api/admin/deletion-requests', workspaceDeletionDtoSchema, { cursor })}
        rowKey={(r) => r.id}
        empty={t('empty')}
        columns={[
          {
            header: t('workspace'),
            cell: (r) => (
              <>
                <bdi className="font-medium">{r.workspaceName}</bdi>
                <Ltr className="block text-xs break-all text-fg-muted">{r.workspaceId}</Ltr>
              </>
            ),
          },
          {
            header: t('requested'),
            cell: (r) => (
              <>
                {formatDateTime(r.requestedAt, locale)}
                {r.requestedByName && <bdi className="block text-xs text-fg-muted">{r.requestedByName}</bdi>}
              </>
            ),
          },
          { header: t('status'), cell: (r) => <Status value={r.status} /> },
          {
            header: t('remaining'),
            cell: (r) =>
              r.credit ? (
                <>
                  {usd(r.credit.available)}
                  <span className="block text-xs text-fg-muted">
                    {t('held')} {usd(r.credit.reserved)}
                  </span>
                </>
              ) : (
                '—'
              ),
          },
        ]}
        actions={(r) => (r.status === 'REQUESTED' ? <DeleteWorkspace request={r} /> : null)}
      />
    </Card>
  );
}
