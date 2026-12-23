'use client';

// The two operator actions on supplier capacity: placing an enforcement hold, and settling the
// capacity of an attempt whose result was lost. Neither moves customer money.
import {
  capacityReservationSchema,
  createSupplyHoldSchema,
  QUOTA_SCOPES,
  resolveCapacityReservationSchema,
  supplierAgreementSchema,
  supplyHoldSchema,
  supplyQuotaGroupSchema,
  type CapacityReservationDto,
} from '@muxai/contracts';
import { Card, CardHeader, formatDateTime, formatInteger, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, integer, text, type FieldDef, type Values } from '@/components/action-dialog';
import { PagedTable } from '@/components/data-table';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, Gate, options, seg, useAccountOptions, useAdminModels, useValueLabel } from './shared.tsx';

export function PlaceHold() {
  const t = useTranslations('supply.holds');
  const label = useValueLabel();
  const accounts = useAccountOptions();
  const agreements = useQuery({
    queryKey: ['admin', 'supply', 'agreement-options'],
    queryFn: async () => (await apiPage(`${BASE}/agreements`, supplierAgreementSchema, { limit: 100 })).data,
  });
  const groups = useQuery({
    queryKey: ['admin', 'supply', 'quota-groups', 'all'],
    queryFn: () => apiData(`${BASE}/quota-groups`, z.array(supplyQuotaGroupSchema)),
  });
  const targets = {
    ACCOUNT: options(accounts.data, (a) => a.id, (a) => `${a.supplierName} — ${a.displayName}`),
    QUOTA_GROUP: options(groups.data, (g) => g.id, (g) => g.name),
    AGREEMENT: options(agreements.data, (a) => a.id, (a) => `${a.supplierName} — ${a.name}`),
  };
  const fields: FieldDef[] = [
    { name: 'scope', label: t('scope'), type: 'select', options: QUOTA_SCOPES.map((s) => ({ value: s, label: label(s) })) },
    // One list per scope, so a target of another scope can never be sent.
    ...QUOTA_SCOPES.map((scope): FieldDef => ({
      name: `target_${scope}`,
      label: t('target'),
      type: 'select',
      options: [{ value: '', label: t('choose') }, ...targets[scope]],
      visible: (v: Values) => v.scope === scope,
    })),
    { name: 'detail', label: t('detail'), type: 'textarea' },
    { name: 'confirm', label: t('placeConfirm'), type: 'checkbox' },
  ];
  return (
    <ActionDialog
      testId="hold-place"
      trigger={t('place')}
      triggerProps={{ size: 'sm' }}
      title={t('place')}
      description={t('placeBody')}
      danger
      fields={fields}
      initial={{ scope: 'ACCOUNT' }}
      toBody={(v) => ({
        confirm: v.confirm === true,
        hold: { scope: text(v, 'scope'), scopeId: text(v, `target_${text(v, 'scope')}`), detail: text(v, 'detail') },
      })}
      schema={z.object({ confirm: z.literal(true), hold: createSupplyHoldSchema })}
      submit={(body: { hold: unknown }) => apiData(`${BASE}/holds`, supplyHoldSchema, { method: 'POST', body: body.hold })}
      submitLabel={t('place')}
    />
  );
}

const FIGURES = ['requests', 'inputTokens', 'outputTokens', 'images', 'audioMs', 'videoMs'] as const;
const OUTCOMES = ['KEEP_ESTIMATE', 'NOT_SENT', 'CONFIRM_USAGE'] as const;

/** Only confirmed usage carries figures; a figure left empty takes the contract's default. */
export function reservationResolution(v: Values) {
  const outcome = text(v, 'outcome');
  const reason = text(v, 'reason');
  if (outcome !== 'CONFIRM_USAGE') return { outcome, reason };
  return {
    outcome,
    reason,
    ...Object.fromEntries(FIGURES.flatMap((f) => (integer(v, f) === null ? [] : [[f, integer(v, f)]]))),
  };
}

export function UnsettledReservations() {
  const t = useTranslations('supply.reconcile');
  const locale = useUiLocale();
  const accounts = useAccountOptions();
  const models = useAdminModels();
  const n = (value: number) => formatInteger(value, locale);
  return (
    <Card>
      <CardHeader title={t('title')} description={t('hint')} />
      <PagedTable<CapacityReservationDto>
        label={t('title')}
        queryKey={['admin', 'supply', 'reservations', 'RECONCILE']}
        fetchPage={(cursor) => apiPage(`${BASE}/capacity/reservations`, capacityReservationSchema, { cursor, state: 'RECONCILE' })}
        empty={t('empty')}
        rowKey={(r) => r.id}
        columns={[
          { header: t('request'), cell: (r) => <Ltr className="text-xs break-all">{`${r.requestId} #${r.attempt}`}</Ltr> },
          { header: t('account'), cell: (r) => <bdi>{accounts.data?.find((a) => a.id === r.accountId)?.displayName ?? r.accountId}</bdi> },
          { header: t('model'), cell: (r) => <bdi>{models.data?.find((m) => m.id === r.modelId)?.displayName ?? r.modelId}</bdi> },
          { header: t('estimate'), cell: (r) => t('estimateValue', { input: n(r.estimate.inputTokens), output: n(r.estimate.maxOutputTokens) }) },
          { header: t('sent'), cell: (r) => (r.dispatchedAt ? formatDateTime(r.dispatchedAt, locale) : t('notSent')) },
          { header: t('why'), cell: (r) => (r.stateReason ? <Ltr className="text-xs break-all">{r.stateReason}</Ltr> : '—') },
        ]}
        actions={(r) => (
          <Gate actions={r.allowedActions} action="resolve" label={t('resolve')}>
            <ActionDialog
              testId="reservation-resolve"
              trigger={t('resolve')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('resolve')}
              description={t('resolveBody')}
              fields={[
                { name: 'outcome', label: t('outcome'), type: 'select', options: OUTCOMES.map((o) => ({ value: o, label: t(`outcomes.${o}`) })) },
                ...FIGURES.map((f): FieldDef => ({ name: f, label: t(`figures.${f}`), type: 'number', visible: (v) => v.outcome === 'CONFIRM_USAGE' })),
                { name: 'reason', label: t('reason'), type: 'textarea' },
              ]}
              initial={{ outcome: 'KEEP_ESTIMATE', requests: '1' }}
              toBody={reservationResolution}
              schema={resolveCapacityReservationSchema}
              submit={(body) => apiData(`${BASE}/capacity/reservations/${seg(r.id)}/resolve`, capacityReservationSchema, { method: 'POST', body })}
              submitLabel={t('resolve')}
            />
          </Gate>
        )}
      />
    </Card>
  );
}
