'use client';

// Quota definitions of one scope, plus the readings and reconciliations of an account.
import {
  confirmQuotaSchema,
  createQuotaDefinitionSchema,
  QUOTA_UNITS,
  quotaDefinitionSchema,
  quotaReconciliationSchema,
  quotaSnapshotSchema,
  STALE_POLICIES,
  updateQuotaDefinitionSchema,
  type QuotaDefinitionDto,
  type QuotaReconciliationDto,
  type QuotaScope,
  type QuotaSnapshotDto,
  type SupplyAccountDto,
} from '@muxai/contracts';
import { Badge, Card, CardHeader, formatDateTime, formatInteger } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, digits, integer, isoOrNull, text, type FieldDef, type Values } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable } from '@/components/data-table';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, Gate, options, seg, useAdminModels, useValueLabel } from './shared.tsx';

const COEFFICIENTS = ['requests', 'inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'images', 'audioMs', 'videoMs'] as const;
const CUSTOM_UNITS = ['INFERENCE_UNITS', 'CREDITS', 'CUSTOM'];

/** The window rule typed into the form. */
export function quotaWindowRule(v: Values) {
  const kind = text(v, 'kind');
  // A bundle is one window from its start and never another.
  if (kind === 'BUNDLE') return { kind: 'FIXED' as const, renews: false, anchorAt: isoOrNull(v, 'anchorAt') ?? '', seconds: integer(v, 'seconds') };
  if (kind === 'FIXED') {
    const anchorAt = isoOrNull(v, 'anchorAt');
    return { kind, seconds: integer(v, 'seconds'), ...(anchorAt === null ? {} : { anchorAt }) };
  }
  if (kind === 'ROLLING') {
    const bucketSeconds = integer(v, 'bucketSeconds');
    return { kind, seconds: integer(v, 'seconds'), ...(bucketSeconds === null ? {} : { bucketSeconds }) };
  }
  if (kind === 'CALENDAR') {
    const anchorDay = integer(v, 'anchorDay');
    return { kind, unit: text(v, 'calendarUnit'), timeZone: text(v, 'timeZone'), ...(anchorDay === null ? {} : { anchorDay }) };
  }
  return { kind, nextResetAt: isoOrNull(v, 'nextResetAt') };
}

/** The server's rule, checked here so that the field is marked instead of the whole form refused. */
export const quotaFormSchema = createQuotaDefinitionSchema.superRefine((value, ctx) => {
  if (value.syncExpected && value.staleAfterSeconds === null) ctx.addIssue({ code: 'custom', path: ['staleAfterSeconds'], message: 'required' });
});

function CreateDefinition({ scope, scopeId, bundleOffered }: { scope: QuotaScope; scopeId: string; bundleOffered: boolean }) {
  const t = useTranslations('supply.quotaAdmin');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const models = useAdminModels();
  const custom = (v: Values) => CUSTOM_UNITS.includes(String(v.unit));
  const windowIs = (...kinds: string[]) => (v: Values) => kinds.includes(String(v.kind));
  const counts = (v: Values, modelId: string) => {
    const chosen = v.modelIds as string[];
    return chosen.length === 0 || chosen.includes(modelId);
  };
  const fields: FieldDef[] = [
    { name: 'unit', label: t('unit'), type: 'select', options: QUOTA_UNITS.map((u) => ({ value: u, label: label(u) })) },
    { name: 'allowance', label: t('allowance'), type: 'number' },
    { name: 'kind', label: t('kind'), type: 'select', options: [...(bundleOffered ? ['BUNDLE'] : []), 'FIXED', 'ROLLING', 'CALENDAR', 'SUPPLIER_SCHEDULE'].map((k) => ({ value: k, label: t(`kinds.${k}`) })) },
    { name: 'seconds', label: t('seconds'), type: 'number', visible: windowIs('FIXED', 'ROLLING', 'BUNDLE') },
    { name: 'anchorAt', label: t('anchorAt'), type: 'datetime-local', hintFor: (v) => t(v.kind === 'BUNDLE' ? 'bundleStartHint' : 'anchorHint'), visible: windowIs('FIXED', 'BUNDLE') },
    { name: 'bucketSeconds', label: t('bucketSeconds'), type: 'number', visible: windowIs('ROLLING') },
    { name: 'calendarUnit', label: t('calendarUnit'), type: 'select', options: ['DAY', 'WEEK', 'MONTH'].map((u) => ({ value: u, label: t(`calendar.${u}`) })), visible: windowIs('CALENDAR') },
    { name: 'timeZone', label: t('timeZone'), ltr: true, visible: windowIs('CALENDAR') },
    { name: 'anchorDay', label: t('anchorDay'), type: 'number', visible: windowIs('CALENDAR') },
    { name: 'nextResetAt', label: t('nextReset'), type: 'datetime-local', visible: windowIs('SUPPLIER_SCHEDULE') },
    ...COEFFICIENTS.map((c): FieldDef => ({ name: `coef_${c}`, label: t(`coefficients.${c}`), type: 'number', hint: t('millionths'), visible: custom })),
    { name: 'modelIds', label: t('models'), type: 'multi', hint: t('modelsHint'), options: options(models.data, (m) => m.id, (m) => m.displayName) },
    // One multiplier per model the quota counts: the chosen ones, or every model when none is chosen.
    ...(models.data ?? []).map(
      (m): FieldDef => ({
        name: `mult_${m.id}`,
        label: t('multiplier', { model: m.displayName }),
        type: 'number',
        hint: t('multiplierHint'),
        visible: (v) => counts(v, m.id),
      }),
    ),
    { name: 'label', label: t('label') },
    { name: 'supplierKey', label: t('supplierKey'), hint: t('supplierKeyHint'), ltr: true },
    { name: 'syncExpected', label: t('syncExpected'), type: 'checkbox' },
    { name: 'staleAfterSeconds', label: t('staleAfter'), type: 'number' },
    { name: 'stalePolicy', label: t('stalePolicy'), type: 'select', options: STALE_POLICIES.map((p) => ({ value: p, label: t(`stale.${p}`) })) },
    { name: 'safetyMargin', label: t('safetyMargin'), type: 'number' },
    { name: 'reportTolerance', label: t('reportTolerance'), type: 'number', hint: t('reportToleranceHint') },
    { name: 'overflowMetered', label: t('overflowMetered'), type: 'checkbox', hint: t('overflowMeteredHint') },
  ];
  return (
    <ActionDialog
      testId="quota-create"
      trigger={t('add')}
      triggerProps={{ size: 'sm' }}
      title={t('add')}
      description={t('addHint')}
      fields={fields}
      initial={{ unit: 'REQUESTS', kind: 'FIXED', seconds: '18000', calendarUnit: 'MONTH', timeZone: 'UTC', stalePolicy: 'REDUCE_WHEN_STALE', safetyMargin: '20', reportTolerance: '1' }}
      toBody={(v) => {
        const margin = integer(v, 'safetyMargin');
        const tolerance = integer(v, 'reportTolerance');
        return {
          scope,
          scopeId,
          unit: text(v, 'unit'),
          allowance: digits(v, 'allowance'),
          window: quotaWindowRule(v),
          modelIds: v.modelIds,
          ...(custom(v) ? { coefficients: Object.fromEntries(COEFFICIENTS.flatMap((c) => (digits(v, `coef_${c}`) === '' ? [] : [[c, digits(v, `coef_${c}`)]]))) } : {}),
          modelMultipliers: Object.fromEntries(
            (models.data ?? []).flatMap((m) => (counts(v, m.id) && digits(v, `mult_${m.id}`) !== '' ? [[m.id, digits(v, `mult_${m.id}`)]] : [])),
          ),
          supplierKey: text(v, 'supplierKey') || null,
          label: text(v, 'label') || null,
          syncExpected: v.syncExpected === true,
          staleAfterSeconds: integer(v, 'staleAfterSeconds'),
          stalePolicy: text(v, 'stalePolicy'),
          safetyMarginBps: margin === null ? undefined : margin * 100,
          reportToleranceBps: tolerance === null ? undefined : tolerance * 100,
          overflowMetered: v.overflowMetered === true,
        };
      }}
      schema={quotaFormSchema}
      submit={(body) => apiData(`${BASE}/quota-definitions`, quotaDefinitionSchema, { method: 'POST', body })}
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

export function QuotaDefinitions({ scope, scopeId, bundleOffered = true }: { scope: QuotaScope; scopeId: string; bundleOffered?: boolean }) {
  const t = useTranslations('supply.quotaAdmin');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const n = (value: string | number) => formatInteger(value, locale);
  return (
    <Card>
      <CardHeader title={t('title')} actions={<CreateDefinition scope={scope} scopeId={scopeId} bundleOffered={bundleOffered} />} />
      <PagedTable<QuotaDefinitionDto>
        label={t('title')}
        queryKey={['admin', 'supply', 'quota-definitions', scope, scopeId]}
        fetchPage={(cursor) => apiPage(`${BASE}/quota-definitions`, quotaDefinitionSchema, { cursor, scope, scopeId })}
        empty={t('empty')}
        emptyBody={t('emptyBody')}
        rowKey={(q) => q.id}
        columns={[
          { header: t('unit'), cell: (q) => <><span>{label(q.unit)}</span>{q.label && <bdi className="block text-xs text-fg-muted">{q.label}</bdi>}</> },
          { header: t('allowance'), cell: (q) => n(q.allowance) },
          {
            header: t('kind'),
            cell: (q) =>
              q.window.kind === 'FIXED' && q.window.renews === false
                ? `${t('kinds.BUNDLE')} · ${t('secondsValue', { count: n(q.window.seconds) })}`
                : q.window.kind === 'FIXED' || q.window.kind === 'ROLLING'
                ? `${t(`kinds.${q.window.kind}`)} · ${t('secondsValue', { count: n(q.window.seconds) })}`
                : q.window.kind === 'CALENDAR'
                  ? `${t(`kinds.${q.window.kind}`)} · ${t(`calendar.${q.window.unit}`)}`
                  : t(`kinds.${q.window.kind}`),
          },
          { header: t('stalePolicy'), cell: (q) => t(`stale.${q.stalePolicy}`) },
        ]}
        actions={(q) => (
          <>
            <Gate actions={q.allowedActions} action="update" label={tc('edit')}>
              <ActionDialog
                trigger={tc('edit')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={tc('edit')}
                description={t('editHint')}
                fields={[
                  { name: 'allowance', label: t('allowance'), type: 'number' },
                  { name: 'label', label: t('label') },
                  { name: 'supplierKey', label: t('supplierKey'), ltr: true },
                  { name: 'stalePolicy', label: t('stalePolicy'), type: 'select', options: STALE_POLICIES.map((p) => ({ value: p, label: t(`stale.${p}`) })) },
                ]}
                initial={{ allowance: q.allowance, label: q.label ?? '', supplierKey: q.supplierKey ?? '', stalePolicy: q.stalePolicy }}
                toBody={(v) => ({ allowance: digits(v, 'allowance'), label: text(v, 'label') || null, supplierKey: text(v, 'supplierKey') || null, stalePolicy: text(v, 'stalePolicy') })}
                schema={updateQuotaDefinitionSchema}
                submit={(body) => apiData(`${BASE}/quota-definitions/${seg(q.id)}`, quotaDefinitionSchema, { method: 'PATCH', body })}
                submitLabel={tc('save')}
                success={tc('saved')}
              />
            </Gate>
            <Gate actions={q.allowedActions} action="archive" label={t('archive')}>
              <ConfirmButton
                label={t('archive')}
                title={t('archive')}
                description={t('archiveBody')}
                action={() => apiData(`${BASE}/quota-definitions/${seg(q.id)}/archive`, quotaDefinitionSchema, { method: 'POST' })}
              />
            </Gate>
          </>
        )}
      />
    </Card>
  );
}

function Readings({ account }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.quotaAdmin');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const url = `${BASE}/accounts/${seg(account.id)}/snapshots`;
  const figure = (value: string | null) => (value === null ? t('notStated') : formatInteger(value, locale));
  return (
    <>
      <Card>
        <CardHeader title={t('readings')} description={t('readingsHint')} />
        <PagedTable<QuotaSnapshotDto>
          label={t('readings')}
          queryKey={['admin', 'supply', 'snapshots', account.id]}
          fetchPage={(cursor) => apiPage(url, quotaSnapshotSchema, { cursor })}
          empty={t('noReadings')}
          rowKey={(s) => s.id}
          columns={[
            { header: t('reportedAt'), cell: (s) => formatDateTime(s.reportedAt, locale) },
            { header: t('unit'), cell: (s) => (s.unit ? label(s.unit) : t('notStated')) },
            { header: t('consumed'), cell: (s) => figure(s.consumed) },
            { header: t('source'), cell: (s) => `${label(s.usageSource)} · ${label(`confidence_${s.confidence}`)}` },
            { header: t('outcome'), cell: (s) => t(`outcomes.${s.outcome}`) },
          ]}
        />
      </Card>
      <Card>
        <CardHeader title={t('reconciliations')} />
        <PagedTable<QuotaReconciliationDto>
          label={t('reconciliations')}
          queryKey={['admin', 'supply', 'reconciliations', account.id]}
          fetchPage={(cursor) => apiPage(`${BASE}/reconciliations`, quotaReconciliationSchema, { cursor, accountId: account.id })}
          empty={t('noReconciliations')}
          rowKey={(r) => r.id}
          columns={[
            { header: t('reportedAt'), cell: (r) => formatDateTime(r.asOf, locale) },
            { header: t('kind'), cell: (r) => (
              <span className="grid justify-items-start gap-1">
                {t(`reconciliationKinds.${r.kind}`)}
                {r.beyondTolerance && <Badge tone="warning">{t('beyondTolerance')}</Badge>}
              </span>
            ) },
            { header: t('previous'), cell: (r) => figure(r.previousConsumed) },
            { header: t('consumed'), cell: (r) => figure(r.reportedConsumed) },
            { header: t('result'), cell: (r) => figure(r.resultingConsumed) },
            { header: t('adopted'), cell: (r) => (r.adopted ? tc('yes') : tc('no')) },
          ]}
        />
      </Card>
    </>
  );
}

/** A figure the operator read at the supplier, against one of the account's definitions. */
function ConfirmReading({ account }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.quotaAdmin');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const url = `${BASE}/accounts/${seg(account.id)}`;
  const definitions = useQuery({
    queryKey: ['admin', 'supply', 'quota-definitions', 'options', account.id],
    queryFn: async () => (await apiPage(`${BASE}/quota-definitions`, quotaDefinitionSchema, { scope: 'ACCOUNT', scopeId: account.id, limit: 100 })).data,
  });
  const choices = options(definitions.data, (q) => q.id, (q) => `${q.label ?? label(q.unit)} (${formatInteger(q.allowance, locale)})`);
  if (!choices.length) return <p className="text-xs text-fg-muted">{t('nothingToConfirm')}</p>;
  return (
    <ActionDialog
      testId="quota-reading"
      trigger={t('confirmReading')}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={t('confirmReading')}
      description={t('confirmHint')}
      initial={{ definitionId: choices[0]!.value }}
      fields={[
        { name: 'definitionId', label: t('definition'), type: 'select', options: choices },
        { name: 'consumed', label: t('consumed'), type: 'number' },
        { name: 'asOf', label: t('asOf'), type: 'datetime-local' },
        { name: 'reason', label: t('reason'), type: 'textarea' },
      ]}
      toBody={(v) => ({ definitionId: text(v, 'definitionId'), consumed: digits(v, 'consumed'), asOf: isoOrNull(v, 'asOf') ?? '', reason: text(v, 'reason') })}
      schema={confirmQuotaSchema}
      submit={(body) => apiData(`${url}/snapshots`, z.object({ ok: z.boolean() }), { method: 'POST', body })}
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

export function AccountQuotaAdmin({ account }: { account: SupplyAccountDto }) {
  return (
    <div className="grid gap-4">
      <QuotaDefinitions scope="ACCOUNT" scopeId={account.id} />
      <div>
        <ConfirmReading account={account} />
      </div>
      <Readings account={account} />
    </div>
  );
}
