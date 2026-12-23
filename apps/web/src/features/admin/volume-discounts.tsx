'use client';

import {
  publishVolumeDiscountRequestSchema,
  volumeDiscountDtoSchema,
} from '@muxai/contracts';
import { Card, CardBody, CardHeader, Field, formatDateTime, Input, Money, formatPercent } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ActionDialog, text } from '@/components/action-dialog';
import { useOverrideField } from '@/components/override-fields';
import { QueryState } from '@/components/page';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { parseTiers, tiersToText } from './tiers.ts';

const PATH = '/api/admin/pricing/volume-discounts';

export function VolumeDiscounts() {
  const t = useTranslations('admin.discounts');
  const pricing = useTranslations('admin.pricing');
  const locale = useUiLocale();
  const override = useOverrideField();
  const [workspaceId, setWorkspaceId] = useState('');
  const schedule = useQuery({
    queryKey: ['admin', 'volume-discounts', workspaceId],
    queryFn: () =>
      apiData(`${PATH}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`, volumeDiscountDtoSchema),
  });

  return (
    <>
      <Field id="discount-workspace" label={t('workspaceId')} hint={t('workspaceHint')}>
        <Input
          id="discount-workspace"
          dir="ltr"
          className="max-w-sm"
          value={workspaceId}
          onChange={(e) => setWorkspaceId(e.target.value.trim())}
        />
      </Field>
      <Card>
        <CardHeader
          title={workspaceId ? t('workspaceSchedule') : t('globalSchedule')}
          description={t('hint')}
          actions={
            schedule.data && (
              <ActionDialog
                testId="publish-discounts"
                trigger={t('edit')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={t('edit')}
                description={t('editHint')}
                submitLabel={pricing('publishConfirm')}
                success={pricing('saved')}
                initial={{ tiers: tiersToText(schedule.data.tiers) }}
                fields={[
                  { name: 'tiers', label: t('tiers'), type: 'textarea', hint: t('tiersHint') },
                  { name: 'note', label: pricing('note') },
                  override,
                ]}
                toBody={(v) => ({
                  workspaceId: workspaceId || null,
                  tiers: parseTiers(text(v, 'tiers')),
                  note: text(v, 'note') || undefined,
                  overrideMinimumPrice: v.overrideMinimumPrice === true || undefined,
                })}
                schema={publishVolumeDiscountRequestSchema}
                submit={(body) => apiData(PATH, volumeDiscountDtoSchema, { method: 'POST', body })}
              />
            )
          }
        />
        <CardBody>
          <QueryState query={schedule}>
            {(data) =>
              data.tiers.length === 0 ? (
                <p className="text-fg-muted">{t('none')}</p>
              ) : (
                <ul className="grid gap-1">
                  {data.tiers.map((tier) => (
                    <li key={tier.minMonthlySpend}>
                      {t('tierFrom')} <Money value={tier.minMonthlySpend} locale={locale} />:{' '}
                      <bdi>{formatPercent(tier.discountBps, locale)}</bdi>
                    </li>
                  ))}
                  {data.createdAt && (
                    <li className="text-xs text-fg-muted">
                      {formatDateTime(data.createdAt, locale)}
                      {data.note ? ` · ${data.note}` : ''}
                    </li>
                  )}
                </ul>
              )
            }
          </QueryState>
        </CardBody>
      </Card>
    </>
  );
}
