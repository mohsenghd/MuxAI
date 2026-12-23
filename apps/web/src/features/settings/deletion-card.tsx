'use client';

import {
  requestWorkspaceDeletionSchema,
  workspaceDeletionDtoSchema,
  workspaceDtoSchema,
} from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatDateTime, formatUsd } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { QueryState } from '@/components/page';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

const PATH = '/api/workspaces/current/deletion';

/** A workspace admin asks for deletion; only the operator carries it out. */
export function DeletionCard({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('settings.deletion');
  const locale = useUiLocale();
  const workspace = useQuery({
    queryKey: ['ws', workspaceId, 'workspace'],
    queryFn: () => apiData('/api/workspaces/current', workspaceDtoSchema),
  });
  const request = useQuery({
    queryKey: ['ws', workspaceId, 'deletion'],
    queryFn: () => apiData(PATH, workspaceDeletionDtoSchema.nullable()),
  });
  const usd = (value: string) => formatUsd(value, locale, { precision: 'cost' });
  return (
    <Card>
      <CardHeader title={t('title')} description={t('body')} />
      <QueryState query={request}>
        {(open) => (
          <CardBody className="grid justify-items-start gap-2">
            {open ? (
              <>
                <p>{t('pending', { date: formatDateTime(open.requestedAt, locale) })}</p>
                {open.credit && (
                  <p className="text-fg-muted">
                    {t('credit', { available: usd(open.credit.available), reserved: usd(open.credit.reserved) })}
                  </p>
                )}
                <ConfirmButton
                  testId="withdraw-deletion"
                  label={t('withdraw')}
                  title={t('withdraw')}
                  description={t('withdrawBody')}
                  success={t('withdrawn')}
                  action={() => apiData(PATH, z.object({ ok: z.boolean() }), { method: 'DELETE' })}
                />
              </>
            ) : (
              <ActionDialog
                testId="request-deletion"
                trigger={t('request')}
                triggerProps={{ variant: 'danger', size: 'sm', disabled: !workspace.data }}
                title={t('request')}
                description={t('requestBody')}
                submitLabel={t('request')}
                danger
                success={t('requested')}
                fields={[{ name: 'confirmName', label: t('confirmName', { name: workspace.data?.name ?? '' }) }]}
                toBody={(v) => ({ confirmName: text(v, 'confirmName') })}
                schema={requestWorkspaceDeletionSchema.refine((b) => b.confirmName === workspace.data?.name, {
                  path: ['confirmName'],
                })}
                submit={(body) => apiData(PATH, workspaceDeletionDtoSchema, { method: 'POST', body })}
              />
            )}
          </CardBody>
        )}
      </QueryState>
    </Card>
  );
}
