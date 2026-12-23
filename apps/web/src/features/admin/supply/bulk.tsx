'use client';

import {
  SUPPLY_ACCOUNT_STATES,
  supplyBulkSchema,
  supplyPoolSchema,
  type SupplyAccountDto,
  type SupplyBulkResultDto,
} from '@muxai/contracts';
import { Badge, formatInteger, normalizeDigits } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { ActionDialog, integer, text, type FieldDef, type Values } from '@/components/action-dialog';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, list, options, useValueLabel } from './shared.tsx';
import { RowResults, rowResultsSchema } from './row-results.tsx';

const ACTIONS = ['enable_routing', 'disable_routing', 'add_to_pool', 'remove_from_pool', 'transition', 'archive', 'set_warning_days'] as const;
const resultSchema = z.object({ succeeded: z.number(), failed: z.number(), rows: rowResultsSchema });

export function bulkBody(v: Values, accountIds: string[]) {
  const action = text(v, 'action');
  const common = { action, accountIds };
  switch (action) {
    case 'add_to_pool':
      return { ...common, poolId: text(v, 'poolId'), weight: integer(v, 'weight') ?? undefined, priority: integer(v, 'priority') ?? undefined };
    case 'remove_from_pool':
      return { ...common, poolId: text(v, 'poolId') };
    case 'transition':
      return { ...common, to: text(v, 'to'), reason: text(v, 'reason') };
    case 'archive':
      return { ...common, reason: text(v, 'reason') };
    case 'set_warning_days':
      return { ...common, warningDays: text(v, 'warningDays') ? list(v, 'warningDays').map((d) => Number(normalizeDigits(d))) : null };
    default:
      return common;
  }
}

/**
 * The dialog stays mounted whatever the selection becomes: applying can remove rows (archive), and
 * the per-row results must stay readable.
 */
export function BulkActions({ selected }: { selected: SupplyAccountDto[] }) {
  const t = useTranslations('supply.bulk');
  const label = useValueLabel();
  const locale = useUiLocale();
  const pools = useQuery({
    queryKey: ['admin', 'supply', 'pool-options'],
    queryFn: async () => (await apiPage(`${BASE}/pools`, supplyPoolSchema, { limit: 100 })).data,
  });
  const count = formatInteger(selected.length, locale);
  // The accounts of the request that was sent, in its order, to name the result rows.
  const [sent, setSent] = useState<SupplyAccountDto[]>([]);
  const inPool = (v: Values) => v.action === 'add_to_pool' || v.action === 'remove_from_pool';
  const fields: FieldDef[] = [
    { name: 'action', label: t('action'), type: 'select', options: ACTIONS.map((a) => ({ value: a, label: t(`actions.${a}`) })) },
    { name: 'poolId', label: t('pool'), type: 'select', visible: inPool, options: [{ value: '', label: '—' }, ...options(pools.data, (p) => p.id, (p) => p.name)] },
    { name: 'weight', label: t('weight'), type: 'number', visible: (v) => v.action === 'add_to_pool' },
    { name: 'priority', label: t('priority'), type: 'number', visible: (v) => v.action === 'add_to_pool' },
    { name: 'to', label: t('newState'), type: 'select', visible: (v) => v.action === 'transition', options: SUPPLY_ACCOUNT_STATES.map((s) => ({ value: s, label: label(s) })) },
    { name: 'reason', label: t('reason'), type: 'textarea', visible: (v) => v.action === 'transition' || v.action === 'archive' },
    { name: 'warningDays', label: t('warningDays'), hint: t('warningDaysHint'), ltr: true, visible: (v) => v.action === 'set_warning_days' },
    { name: 'confirm', label: t('confirm', { count }), type: 'checkbox' },
  ];
  return (
    <span className="flex flex-wrap items-center gap-2">
    <ActionDialog
      testId="bulk"
      trigger={selected.length ? t('titleCount', { count }) : t('title')}
      triggerProps={{ size: 'sm', variant: 'secondary', disabled: selected.length === 0, 'aria-describedby': selected.length ? undefined : 'bulk-none' }}
      title={t('titleCount', { count })}
      description={t('hint')}
      fields={fields}
      initial={{ action: 'enable_routing', to: 'MAINTENANCE', weight: '1', priority: '100' }}
      toBody={(v) => ({ confirm: v.confirm === true, request: bulkBody(v, selected.map((a) => a.id)) })}
      schema={z.object({ confirm: z.literal(true), request: supplyBulkSchema })}
      submit={(body: { request: unknown }): Promise<SupplyBulkResultDto> => {
        setSent(selected);
        return apiData(`${BASE}/accounts/bulk`, resultSchema, { method: 'POST', body: body.request });
      }}
      submitLabel={t('apply')}
      result={(r) => (
        <div className="grid gap-3">
          <p className="flex flex-wrap gap-2">
            <Badge tone="success">{t('succeeded', { count: formatInteger(r.succeeded, locale) })}</Badge>
            <Badge tone={r.failed ? 'danger' : 'neutral'}>{t('failed', { count: formatInteger(r.failed, locale) })}</Badge>
          </p>
          <RowResults rows={r.rows} name={(row) => sent[row.row]?.displayName} />
        </div>
      )}
    />
      {selected.length === 0 && (
        <span id="bulk-none" className="text-xs text-fg-muted">
          {t('selectFirst')}
        </span>
      )}
    </span>
  );
}
