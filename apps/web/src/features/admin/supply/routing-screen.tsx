'use client';

import {
  createRoutingPolicySchema,
  HYBRID_POLICIES,
  previewRoutingPolicySchema,
  QUOTA_UNITS,
  supplyPoolMemberSchema,
  ROUTING_STRATEGIES,
  routingPlanSchema,
  routingPolicyProblem,
  routingPolicySchema,
  routingPreviewSchema,
  simulateRoutingSchema,
  SUPPLY_SURFACES,
  supplyPoolSchema,
  updateRoutingPolicySchema,
  type RoutingPolicyConfig,
  type RoutingPolicyDto,
  type RoutingPolicyScope,
} from '@muxai/contracts';
import { Button, Card, CardBody, CardHeader, formatDateTime, formatInteger, Field, Input, Select } from '@muxai/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { ActionDialog, digits, integer, text, type FieldDef, type Values } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { SectionTabs } from '@/components/section-tabs';
import { apiData, apiPage } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { RoutingCharts } from '../supply-analytics/routing-charts.tsx';
import { Decisions, SourceHealth } from './health-decisions.tsx';
import { PlanView } from './plan-view.tsx';
import { BASE, Gate, options, seg, SupplyStatus, useAdminModels, useReasonText, useValueLabel, useWorkspaces } from './shared.tsx';

const WEIGHTS = ['capacity', 'cost', 'reliability', 'latency', 'expiry'] as const;
const DEFAULT_WEIGHTS = { capacity: 30, cost: 25, reliability: 20, latency: 15, expiry: 10 };
const CONSTRAINTS = ['minMarginBps', 'maxErrorRatePct', 'maxLatencyMs', 'capacityReserveBps'] as const;
const scored = (strategy: unknown) => strategy === 'SMART_COMPOSITE' || strategy === 'BALANCED';
const fallback = (strategy: unknown) => strategy === 'SUBSCRIPTION_PREFERRED' || strategy === 'API_PREFERRED';

/** The policy configuration typed into the form; only the fields the strategy uses are sent. */
export function policyConfig(v: Values): RoutingPolicyConfig {
  const config: Record<string, unknown> = {};
  const strategy = text(v, 'strategy');
  if (scored(strategy)) {
    config.weights = Object.fromEntries(WEIGHTS.map((w) => [w, integer(v, `weight_${w}`) ?? 0]));
    const tolerance = integer(v, 'tolerance');
    if (tolerance !== null) config.tolerance = tolerance;
  }
  if (fallback(strategy)) config.allowFallback = v.allowFallback === true;
  const constraints = Object.fromEntries(CONSTRAINTS.flatMap((c) => (digits(v, c) === '' ? [] : [[c, integer(v, c)]])));
  const reserves = Object.keys(v)
    .filter((name) => name.startsWith('reservePct:'))
    .flatMap((name) => {
      const accountId = name.slice('reservePct:'.length);
      const percent = integer(v, name);
      const amount = digits(v, `reserveAmount:${accountId}`);
      if (percent === null && amount === '') return [];
      // Both filled in is sent as both, so that the schema says to give one.
      return [
        {
          accountId,
          ...(percent === null ? {} : { reserveBps: percent }),
          ...(amount === '' ? {} : { reserveUnits: { unit: text(v, `reserveUnit:${accountId}`), amount } }),
        },
      ];
    });
  if (reserves.length) Object.assign(constraints, { accountReserves: reserves });
  if (Object.keys(constraints).length) config.constraints = constraints;
  return config as RoutingPolicyConfig;
}

export function PolicyDialog({ scope, scopeId, policy }: { scope: RoutingPolicyScope; scopeId: string; policy?: RoutingPolicyDto }) {
  const t = useTranslations('supply.policies');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const strategies: readonly string[] = scope === 'POOL' ? ROUTING_STRATEGIES : HYBRID_POLICIES;
  const members = useQuery({
    queryKey: ['admin', 'supply', 'members', scopeId],
    queryFn: () => apiData(`${BASE}/pools/${seg(scopeId)}/members`, z.array(supplyPoolMemberSchema)),
    enabled: scope === 'POOL',
    retry: false,
  });
  const td = useTranslations('supply-connections.distribution');
  const saved = policy?.config;
  const kept = saved?.constraints?.accountReserves ?? [];
  // The pool's members, and whoever already has a reserve, so that saving never drops one unseen.
  const reserved = scope === 'POOL' ? [...new Set([...(members.data ?? []).map((m) => m.accountId), ...kept.map((r) => r.accountId)])] : [];
  const nameOf = (accountId: string) => members.data?.find((m) => m.accountId === accountId)?.accountName ?? accountId;
  const reserveFields = reserved.flatMap((id): FieldDef[] => [
    { name: `reservePct:${id}`, label: td('reservePercent', { account: nameOf(id) }), type: 'number', hint: td('reserveHint') },
    { name: `reserveAmount:${id}`, label: td('reserveAmount', { account: nameOf(id) }), type: 'number' },
    { name: `reserveUnit:${id}`, label: td('reserveUnit', { account: nameOf(id) }), type: 'select', options: QUOTA_UNITS.map((u) => ({ value: u, label: label(u) })) },
  ]);
  const fields: FieldDef[] = [
    { name: 'strategy', label: t('strategy'), type: 'select', options: strategies.map((s) => ({ value: s, label: label(s) })) },
    ...WEIGHTS.map((w): FieldDef => ({ name: `weight_${w}`, label: t(`weights.${w}`), type: 'number', visible: (v) => scored(v.strategy) })),
    { name: 'tolerance', label: t('tolerance'), type: 'number', hint: t('toleranceHint'), visible: (v) => scored(v.strategy) },
    { name: 'allowFallback', label: t('allowFallback'), type: 'checkbox', visible: (v) => fallback(v.strategy) },
    ...CONSTRAINTS.filter((c) => scope === 'POOL' || c !== 'capacityReserveBps').map(
      (c): FieldDef => ({ name: c, label: t(`constraints.${c}`), type: 'number', hint: t(c === 'capacityReserveBps' ? 'capacityReserveHint' : 'notLimited') }),
    ),
    ...reserveFields,
    { name: 'note', label: t('note'), type: 'textarea' },
  ];
  // The fields of the form are fixed when it opens, so the members are read first.
  if (scope === 'POOL' && members.isLoading) return null;
  return (
    <ActionDialog
      testId={policy ? 'policy-edit' : 'policy-create'}
      trigger={policy ? tc('edit') : t('newDraft')}
      triggerProps={{ size: 'sm', variant: policy ? 'secondary' : 'primary' }}
      title={policy ? t('editDraft') : t('newDraft')}
      description={t('draftHint')}
      fields={fields}
      initial={{
        strategy: policy?.strategy ?? strategies[0]!,
        ...Object.fromEntries(WEIGHTS.map((w) => [`weight_${w}`, String((saved?.weights ?? DEFAULT_WEIGHTS)[w])])),
        tolerance: saved?.tolerance?.toString() ?? '',
        allowFallback: saved?.allowFallback ?? true,
        ...Object.fromEntries(CONSTRAINTS.map((c) => [c, saved?.constraints?.[c]?.toString() ?? ''])),
        ...Object.fromEntries(
          reserved.flatMap((id) => {
            const r = kept.find((x) => x.accountId === id);
            return [
              [`reservePct:${id}`, r?.reserveBps?.toString() ?? ''],
              [`reserveAmount:${id}`, r?.reserveUnits?.amount ?? ''],
              [`reserveUnit:${id}`, r?.reserveUnits?.unit ?? QUOTA_UNITS[0]],
            ];
          }),
        ),
        note: policy?.note ?? '',
      }}
      toBody={(v) => {
        const body = { strategy: text(v, 'strategy'), config: policyConfig(v), note: text(v, 'note') || null };
        return policy ? body : { scope, scopeId, ...body };
      }}
      schema={
        policy
          ? updateRoutingPolicySchema.refine((b) => !routingPolicyProblem(scope, b.strategy!, b.config ?? {}), { path: ['strategy'] })
          : createRoutingPolicySchema
      }
      submit={(body) =>
        apiData(policy ? `${BASE}/routing/policies/${seg(policy.id)}` : `${BASE}/routing/policies`, routingPolicySchema, {
          method: policy ? 'PATCH' : 'POST',
          body,
        })
      }
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

function requestFields(say: (key: string) => string, models: { value: string; label: string }[], workspaces: { value: string; label: string }[], modelOptional = false): FieldDef[] {
  return [
    { name: 'modelId', label: say('model'), type: 'select', options: [{ value: '', label: modelOptional ? say('anyPoolModel') : say('choose') }, ...models] },
    { name: 'workspaceId', label: say('workspace'), type: 'select', options: [{ value: '', label: say('choose') }, ...workspaces] },
    { name: 'surface', label: say('surface'), type: 'select', options: SUPPLY_SURFACES.map((s) => ({ value: s, label: say(`surfaces.${s}`) })) },
    { name: 'inputTokens', label: say('inputTokens'), type: 'number' },
    { name: 'maxOutputTokens', label: say('outputTokens'), type: 'number' },
  ];
}

const requestBody = (v: Values) => ({
  ...(text(v, 'modelId') ? { modelId: text(v, 'modelId') } : {}),
  workspaceId: text(v, 'workspaceId'),
  surface: text(v, 'surface'),
  inputTokens: integer(v, 'inputTokens') ?? undefined,
  maxOutputTokens: integer(v, 'maxOutputTokens') ?? undefined,
});

function useRequestOptions() {
  const models = useAdminModels();
  const workspaces = useWorkspaces();
  return {
    models: options(models.data, (m) => m.id, (m) => m.displayName),
    workspaces: options(workspaces.data, (w) => w.id, (w) => w.name),
  };
}

function Preview({ policy }: { policy: RoutingPolicyDto }) {
  const t = useTranslations('supply.simulator');
  const reason = useReasonText();
  const choices = useRequestOptions();
  const modelName = (id: string) => choices.models.find((m) => m.value === id)?.label ?? id;
  return (
    <ActionDialog
      testId="policy-preview"
      trigger={t('preview')}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={t('preview')}
      description={t('readOnly')}
      fields={requestFields(t, choices.models, choices.workspaces, policy.scope === 'POOL')}
      initial={{ modelId: policy.scope === 'MODEL' ? policy.scopeId : '', surface: 'api', inputTokens: '1000', maxOutputTokens: '500' }}
      toBody={(v) => requestBody(v)}
      schema={previewRoutingPolicySchema}
      submit={(body) => apiData(`${BASE}/routing/policies/${seg(policy.id)}/preview`, routingPreviewSchema, { method: 'POST', body })}
      submitLabel={t('run')}
      refresh={false}
      result={(r) => (
        <div className="grid gap-4">
          {r.blockedBy && <p className="rounded-md bg-danger-soft px-3 py-2 text-danger">{t('blocked', { reason: reason(r.blockedBy) })}</p>}
          <p>{t('usedModel', { model: modelName(r.modelId) })}</p>
          <h3 className="font-semibold">{t('proposed')}</h3>
          <PlanView plan={r.proposed} />
          <h3 className="font-semibold">{t('current')}</h3>
          <PlanView plan={r.current} />
        </div>
      )}
    />
  );
}

function Policies() {
  const t = useTranslations('supply.policies');
  const label = useValueLabel();
  const locale = useUiLocale();
  const models = useAdminModels();
  const pools = useQuery({ queryKey: ['admin', 'supply', 'pool-options'], queryFn: async () => (await apiPage(`${BASE}/pools`, supplyPoolSchema, { limit: 100 })).data });
  const [scope, setScope] = useState<RoutingPolicyScope>('POOL');
  const [target, setTarget] = useState('');
  const targets = scope === 'POOL' ? options(pools.data, (p) => p.id, (p) => p.name) : options(models.data, (m) => m.id, (m) => m.displayName);
  return (
    <Card>
      <CardBody className="flex flex-wrap items-center gap-2 border-b border-border">
        <Select
          className="w-auto"
          aria-label={t('scope')}
          value={scope}
          onChange={(e) => {
            setScope(e.target.value as RoutingPolicyScope);
            setTarget('');
          }}
        >
          <option value="POOL">{t('poolScope')}</option>
          <option value="MODEL">{t('modelScope')}</option>
        </Select>
        <Select className="w-auto max-w-full" aria-label={scope === 'POOL' ? t('pool') : t('model')} value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">{scope === 'POOL' ? t('choosePool') : t('chooseModel')}</option>
          {targets.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
        {target && <PolicyDialog key={`${scope}:${target}`} scope={scope} scopeId={target} />}
        <p className="basis-full text-xs text-fg-muted">{t('defaultHint')}</p>
      </CardBody>
      {target ? (
        <PagedTable<RoutingPolicyDto>
          label={t('versions')}
          queryKey={['admin', 'supply', 'policies', scope, target]}
          fetchPage={(cursor) => apiPage(`${BASE}/routing/policies`, routingPolicySchema, { cursor, scope, scopeId: target })}
          empty={t('empty')}
          rowKey={(p) => p.id}
          columns={[
            { header: t('version'), cell: (p) => formatInteger(p.version, locale) },
            { header: t('strategy'), cell: (p) => label(p.strategy) },
            { header: t('status'), cell: (p) => <SupplyStatus value={p.status} /> },
            { header: t('note'), cell: (p) => (p.note ? <bdi>{p.note}</bdi> : '—') },
            {
              header: t('activatedBy'),
              cell: (p) => (p.activatedAt ? <bdi>{`${p.activatedBy?.name ?? '—'}, ${formatDateTime(p.activatedAt, locale)}`}</bdi> : '—'),
            },
          ]}
          actions={(p) => (
            <>
              <Gate actions={p.allowedActions} action="edit" label={t('edit')}>
                <PolicyDialog scope={p.scope} scopeId={p.scopeId} policy={p} />
              </Gate>
              <Gate actions={p.allowedActions} action="preview" label={t('preview')}>
                <Preview policy={p} />
              </Gate>
              <Gate actions={p.allowedActions} action="activate" label={t('activate')}>
                <ConfirmButton
                  testId="policy-activate"
                  danger={false}
                  label={t('activate')}
                  title={t('activate')}
                  description={t('activateBody')}
                  action={() => apiData(`${BASE}/routing/policies/${seg(p.id)}/activate`, routingPolicySchema, { method: 'POST' })}
                />
              </Gate>
              <Gate actions={p.allowedActions} action="discard" label={t('discard')}>
                <ConfirmButton
                  label={t('discard')}
                  title={t('discard')}
                  description={t('discardBody')}
                  action={() => apiData(`${BASE}/routing/policies/${seg(p.id)}/discard`, routingPolicySchema, { method: 'POST' })}
                />
              </Gate>
            </>
          )}
        />
      ) : (
        <CardBody>
          <p className="text-fg-muted">{t('pickTarget')}</p>
        </CardBody>
      )}
    </Card>
  );
}

/** Asks what would happen. It reserves nothing, sends nothing and stores nothing. */
function Simulator() {
  const t = useTranslations('supply.simulator');
  const tc = useTranslations('common');
  const message = useErrorMessage();
  const choices = useRequestOptions();
  const prefix = useId();
  const [values, setValues] = useState<Values>({ modelId: '', workspaceId: '', surface: 'api', inputTokens: '1000', maxOutputTokens: '500' });
  const [invalid, setInvalid] = useState(false);
  const run = useMutation({
    mutationFn: (body: unknown) => apiData(`${BASE}/routing/simulate`, routingPlanSchema, { method: 'POST', body }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body = requestBody(values);
    const ok = simulateRoutingSchema.safeParse(body).success;
    setInvalid(!ok);
    if (ok) run.mutate(body);
  };
  return (
    <Card>
      <CardHeader title={t('title')} description={t('readOnly')} />
      <CardBody className="grid gap-4">
        <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" noValidate onSubmit={submit}>
          {requestFields(t, choices.models, choices.workspaces).map((f) => (
            <Field key={f.name} id={`${prefix}-${f.name}`} label={f.label}>
              {f.type === 'select' ? (
                <Select id={`${prefix}-${f.name}`} value={String(values[f.name])} onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}>
                  {f.options?.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              ) : (
                <Input id={`${prefix}-${f.name}`} dir="ltr" inputMode="numeric" value={String(values[f.name])} onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))} />
              )}
            </Field>
          ))}
          <div className="flex items-end">
            <Button type="submit" data-testid="simulate" loading={run.isPending}>
              {t('run')}
            </Button>
          </div>
        </form>
        {(invalid || run.error) && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
            {invalid ? tc('invalidInput') : message(run.error)}
          </p>
        )}
        {run.data && <PlanView plan={run.data} />}
      </CardBody>
    </Card>
  );
}

export function RoutingScreen() {
  const t = useTranslations('supply.policies');
  return (
    <RequireOperator>
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SectionTabs
        label={t('title')}
        tabs={[
          ['policies', t('tabPolicies'), <Policies key="p" />],
          ['simulator', t('tabSimulator'), <Simulator key="s" />],
          ['activity', t('tabActivity'), <RoutingCharts key="a" />],
          ['health', t('tabHealth'), <SourceHealth key="h" />],
          ['decisions', t('tabDecisions'), <Decisions key="d" />],
        ]}
      />
    </RequireOperator>
  );
}
