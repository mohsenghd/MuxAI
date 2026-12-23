'use client';

import {
  liftSupplyHoldSchema,
  resolveSupplyIncidentSchema,
  SUPPLY_INCIDENT_STATUSES,
  supplyHoldSchema,
  supplyIncidentSchema,
  type SupplyHoldDto,
  type SupplyIncidentDto,
} from '@muxai/contracts';
import { Card, CardBody, CardHeader, Checkbox, formatDateTime, formatInteger, Ltr, Select } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { ActionDialog, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { PlaceHold, UnsettledReservations } from './capacity-operations.tsx';
import { BASE, Gate, seg, SupplyStatus, useAccountOptions, useValueLabel } from './shared.tsx';

function Holds() {
  const t = useTranslations('supply.holds');
  const label = useValueLabel();
  const locale = useUiLocale();
  const accounts = useAccountOptions();
  const [lifted, setLifted] = useState(false);
  const account = (id: string | null) => (id ? (accounts.data?.find((a) => a.id === id)?.displayName ?? id) : null);
  return (
    <Card>
      <CardHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={lifted} onChange={(e) => setLifted(e.target.checked)} />
              {t('includeLifted')}
            </label>
            <PlaceHold />
          </div>
        }
      />
      <PagedTable<SupplyHoldDto>
        label={t('title')}
        queryKey={['admin', 'supply', 'holds', lifted]}
        fetchPage={(cursor) => apiPage(`${BASE}/holds`, supplyHoldSchema, { cursor, includeLifted: lifted ? 'true' : undefined })}
        empty={t('empty')}
        rowKey={(h) => h.id}
        columns={[
          {
            header: t('scope'),
            cell: (h) => (
              <span className="grid">
                <span>{label(h.scope)}</span>
                {h.scope === 'ACCOUNT' ? <bdi className="text-xs text-fg-muted">{account(h.scopeId)}</bdi> : <Ltr className="text-xs break-all text-fg-muted">{h.scopeId}</Ltr>}
              </span>
            ),
          },
          { header: t('cause'), cell: (h) => label(h.cause) },
          { header: t('origin'), cell: (h) => <bdi>{account(h.originAccountId) ?? '—'}</bdi> },
          { header: t('detail'), cell: (h) => <bdi>{h.detail}</bdi> },
          { header: t('placedAt'), cell: (h) => formatDateTime(h.placedAt, locale) },
          {
            header: t('lifted'),
            cell: (h) => (h.liftedAt ? <bdi>{`${formatDateTime(h.liftedAt, locale)} — ${h.liftReason ?? ''}`}</bdi> : t('stillHeld')),
          },
        ]}
        actions={(h) => (
          <Gate actions={h.allowedActions} action="lift" label={t('lift')}>
            <ActionDialog
              testId="hold-lift"
              trigger={t('lift')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('lift')}
              description={t('liftBody')}
              danger
              fields={[
                { name: 'reason', label: t('reason'), type: 'textarea' },
                { name: 'confirm', label: t('confirm'), type: 'checkbox' },
              ]}
              toBody={(v) => ({ confirm: v.confirm === true, lift: { reason: text(v, 'reason') } })}
              schema={z.object({ confirm: z.literal(true), lift: liftSupplyHoldSchema })}
              submit={(body: { lift: unknown }) => apiData(`${BASE}/holds/${seg(h.id)}/lift`, supplyHoldSchema, { method: 'POST', body: body.lift })}
              submitLabel={t('lift')}
            />
          </Gate>
        )}
      />
    </Card>
  );
}

function Incidents() {
  const t = useTranslations('supply.incidents');
  const label = useValueLabel();
  const locale = useUiLocale();
  const [status, setStatus] = useState('UNRESOLVED');
  const code = (value: string) => (t.has(`codes.${value}`) ? t(`codes.${value}`) : value);
  const by = (name: string | null | undefined, at: string | null) => (at ? <bdi>{`${name ?? '—'}, ${formatDateTime(at, locale)}`}</bdi> : null);
  return (
    <Card>
      <CardBody className="grid gap-2 border-b border-border">
        <Select className="w-auto justify-self-start" aria-label={t('status')} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="UNRESOLVED">{t('unresolved')}</option>
          {SUPPLY_INCIDENT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {label(s)}
            </option>
          ))}
          <option value="">{t('all')}</option>
        </Select>
        <p className="text-xs text-fg-muted">{t('resolveNote')}</p>
      </CardBody>
      <PagedTable<SupplyIncidentDto>
        label={t('title')}
        queryKey={['admin', 'supply', 'incidents', status]}
        fetchPage={(cursor) => apiPage(`${BASE}/incidents`, supplyIncidentSchema, { cursor, status: status || undefined })}
        empty={t('empty')}
        rowKey={(i) => i.id}
        columns={[
          {
            header: t('incident'),
            cell: (i) => (
              <span className="grid justify-items-start gap-1">
                <span className="font-medium">{code(i.code)}</span>
                <span className="text-xs text-fg-muted">{label(i.failureClass)}</span>
                <bdi className="text-xs break-words text-fg-muted">{i.detail}</bdi>
              </span>
            ),
          },
          { header: t('account'), cell: (i) => (i.accountName ? <bdi>{i.accountName}</bdi> : '—') },
          {
            header: t('seen'),
            cell: (i) => (
              <span className="grid text-sm">
                <span>{formatDateTime(i.lastSeenAt, locale)}</span>
                <span className="text-xs text-fg-muted">{t('occurrences', { count: formatInteger(i.occurrences, locale) })}</span>
              </span>
            ),
          },
          {
            header: t('status'),
            cell: (i) => (
              <span className="grid justify-items-start gap-1 text-xs">
                <SupplyStatus value={i.status} />
                {by(i.acknowledgedBy?.name, i.acknowledgedAt)}
                {by(i.resolvedBy?.name, i.resolvedAt)}
                {i.resolution && <bdi>{i.resolution}</bdi>}
                {/* null: the capacity engine could not be asked, which is not the same as no hold. */}
                {i.openHoldIds === null ? (
                  <span className="text-warning">{t('holdsUnknown')}</span>
                ) : (
                  i.openHoldIds.length > 0 && <span className="text-warning">{t('holdsOpen', { count: i.openHoldIds.length })}</span>
                )}
              </span>
            ),
          },
        ]}
        actions={(i) => (
          <>
            <Gate actions={i.allowedActions} action="acknowledge" label={t('acknowledge')}>
              <ConfirmButton
                testId="incident-ack"
                danger={false}
                label={t('acknowledge')}
                title={t('acknowledge')}
                description={t('acknowledgeBody')}
                action={() => apiData(`${BASE}/incidents/${seg(i.id)}/acknowledge`, supplyIncidentSchema, { method: 'POST' })}
              />
            </Gate>
            <Gate actions={i.allowedActions} action="resolve" label={t('resolve')}>
              <ActionDialog
                testId="incident-resolve"
                trigger={t('resolve')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={t('resolve')}
                description={t('resolveNote')}
                fields={[{ name: 'resolution', label: t('resolution'), type: 'textarea' }]}
                toBody={(v) => ({ resolution: text(v, 'resolution') })}
                schema={resolveSupplyIncidentSchema}
                submit={(body) => apiData(`${BASE}/incidents/${seg(i.id)}/resolve`, supplyIncidentSchema, { method: 'POST', body })}
                submitLabel={t('resolve')}
              />
            </Gate>
          </>
        )}
      />
    </Card>
  );
}

export function IncidentsScreen() {
  const t = useTranslations('supply.incidents');
  return (
    <RequireOperator>
      <div className="grid grid-cols-1 gap-4">
        <PageHeader title={t('title')} description={t('subtitle')} />
        <Incidents />
        <Holds />
        <UnsettledReservations />
      </div>
    </RequireOperator>
  );
}
