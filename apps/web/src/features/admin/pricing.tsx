'use client';

import {
  adminPriceDtoSchema,
  priceScopeSchema,
  publishPriceRequestSchema,
  setModelMarginRequestSchema,
  withdrawPriceRequestSchema,
  type AdminPriceDto,
  type PriceScopeDto,
} from '@muxai/contracts';
import { bpsToPercent, Card, CardHeader, Field, formatDateTime, Input, Ltr, Select, formatPercent } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { ActionDialog, bps, isoOrNull, money, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { useOverrideField } from '@/components/override-fields';
import { PagedTable, QueryTable, type Column } from '@/components/data-table';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { PriceLines, priceValues, useAdminModels, usePriceFields, PRICE_KEYS } from './models-routes.tsx';

const BASE = '/api/admin/pricing';

function PublishDialog({ scope, workspaceId, price }: { scope: PriceScopeDto; workspaceId: string; price?: AdminPriceDto }) {
  const t = useTranslations('admin.pricing');
  const priceFields = usePriceFields();
  const override = useOverrideField();
  const models = useAdminModels();
  const options = (models.data ?? []).map((m) => ({ value: m.id, label: m.id }));
  const title = price ? t('publishFor', { model: price.modelId }) : t('publish');
  return (
    <ActionDialog
      testId="publish-price"
            trigger={price ? t('newVersion') : t('publish')}
      triggerProps={price ? { size: 'sm', variant: 'secondary' } : { disabled: options.length === 0 || (scope !== 'PUBLIC' && !workspaceId) }}
      title={title}
      description={t('publishHint')}
      submitLabel={t('publishConfirm')}
      success={t('saved')}
      initial={{
        modelId: price?.modelId ?? options[0]?.value ?? '',
        ...Object.fromEntries(PRICE_KEYS.map((k) => [k, price?.prices[k] ?? ''])),
        margin: typeof price?.targetMarginBps === 'number' ? bpsToPercent(price.targetMarginBps) : '',
      }}
      fields={[
        ...(price ? [] : [{ name: 'modelId', label: t('model'), type: 'select' as const, options }]),
        ...priceFields,
        { name: 'margin', label: t('targetMargin'), hint: t('marginHint'), type: 'money' },
        { name: 'effectiveAt', label: t('effectiveAt'), type: 'datetime-local' },
        { name: 'note', label: t('note') },
        override,
      ]}
      toBody={(v) => ({
        modelId: price?.modelId ?? text(v, 'modelId'),
        scope,
        workspaceId: scope === 'PUBLIC' ? undefined : workspaceId,
        prices: priceValues(v, money),
        targetMarginBps: bps(v, 'margin'),
        effectiveAt: isoOrNull(v, 'effectiveAt') ?? undefined,
        note: text(v, 'note') || undefined,
        overrideMinimumPrice: v.overrideMinimumPrice === true || undefined,
      })}
      schema={publishPriceRequestSchema}
      submit={(body) => apiData(BASE, adminPriceDtoSchema, { method: 'POST', body })}
    />
  );
}

function usePriceColumns(): Column<AdminPriceDto>[] {
  const t = useTranslations('admin.pricing');
  const locale = useUiLocale();
  const margin = (value: number) => formatPercent(value, locale);
  return [
    { header: t('model'), cell: (p) => <Ltr className="break-all">{p.modelId}</Ltr> },
    { header: t('prices'), cell: (p) => (p.withdrawn ? t('withdrawn') : <PriceLines prices={p.prices} />) },
    {
      header: t('targetMargin'),
      cell: (p) => (
        <>
          <bdi>{margin(p.effectiveMarginBps)}</bdi>
          {p.targetMarginBps === null && <span className="block text-xs text-fg-muted">{t('inherited')}</span>}
        </>
      ),
    },
    {
      header: t('effectiveAt'),
      cell: (p) => (
        <>
          {formatDateTime(p.effectiveAt, locale)}
          {p.note && <span className="block text-xs text-fg-muted">{p.note}</span>}
        </>
      ),
    },
  ];
}

export function CustomerPricing() {
  const t = useTranslations('admin.pricing');
  const [scope, setScope] = useState<PriceScopeDto>('PUBLIC');
  const [workspaceId, setWorkspaceId] = useState('');
  const columns = usePriceColumns();
  const override = useOverrideField();
  const ready = scope === 'PUBLIC' || workspaceId !== '';
  const query = new URLSearchParams({ scope, ...(scope === 'PUBLIC' ? {} : { workspaceId }) }).toString();
  const current = useQuery({
    queryKey: ['admin', 'pricing', 'current', scope, workspaceId],
    queryFn: () => apiData(`${BASE}/current?${query}`, z.array(adminPriceDtoSchema)),
    enabled: ready,
  });

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field id="price-scope" label={t('scope')}>
          <Select id="price-scope" className="w-48" value={scope} onChange={(e) => setScope(e.target.value as PriceScopeDto)}>
            {priceScopeSchema.options.map((s) => (
              <option key={s} value={s}>
                {t(`scopes.${s}`)}
              </option>
            ))}
          </Select>
        </Field>
        {scope !== 'PUBLIC' && (
          <Field id="price-workspace" label={t('workspaceId')}>
            <Input id="price-workspace" dir="ltr" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value.trim())} />
          </Field>
        )}
        <div className="ms-auto">
          <PublishDialog scope={scope} workspaceId={workspaceId} />
        </div>
      </div>
      {ready && (
        <Card>
          <CardHeader title={t('inForce')} />
          <QueryTable
            query={current}
            label={t('inForce')}
            empty={t('none')}
            rowKey={(p) => p.priceVersionId}
            columns={columns}
            actions={(p) => (
              <>
                <PublishDialog scope={scope} workspaceId={workspaceId} price={p} />
                {scope === 'PUBLIC' && (
                  <ActionDialog
                    trigger={t('setMargin')}
                    triggerProps={{ size: 'sm', variant: 'secondary' }}
                    title={t('setMargin')}
                    description={t('setMarginHint')}
                    submitLabel={t('publishConfirm')}
                    success={t('saved')}
                    initial={{ margin: p.targetMarginBps === null ? '' : bpsToPercent(p.targetMarginBps) }}
                    fields={[
                      { name: 'margin', label: t('targetMargin'), type: 'money', hint: t('marginHint') },
                      { name: 'note', label: t('note') },
                      override,
                    ]}
                    toBody={(v) => ({
                      targetMarginBps: bps(v, 'margin'),
                      note: text(v, 'note') || undefined,
                      overrideMinimumPrice: v.overrideMinimumPrice === true || undefined,
                    })}
                    schema={setModelMarginRequestSchema}
                    submit={(body) =>
                      apiData(`${BASE}/models/${encodeURIComponent(p.modelId)}/margin`, adminPriceDtoSchema, { method: 'PUT', body })
                    }
                  />
                )}
                <ConfirmButton
                  label={t('withdraw')}
                  title={t('withdraw')}
                  description={scope === 'PUBLIC' ? t('withdrawPublicBody') : t('withdrawBody')}
                  success={t('saved')}
                  action={() =>
                    apiData(`${BASE}/withdraw`, adminPriceDtoSchema, {
                      method: 'POST',
                      body: withdrawPriceRequestSchema.parse({
                        modelId: p.modelId,
                        scope,
                        workspaceId: scope === 'PUBLIC' ? undefined : workspaceId,
                      }),
                    })
                  }
                />
              </>
            )}
          />
        </Card>
      )}
      <Card>
        <CardHeader title={t('history')} />
        <PagedTable<AdminPriceDto>
          label={t('history')}
          queryKey={['admin', 'pricing', 'history', scope, workspaceId]}
          fetchPage={(cursor) =>
            apiPage(`${BASE}/history`, adminPriceDtoSchema, { scope, workspaceId: workspaceId || undefined, cursor })
          }
          empty={t('none')}
          rowKey={(p) => p.priceVersionId}
          columns={columns}
        />
      </Card>
    </>
  );
}
