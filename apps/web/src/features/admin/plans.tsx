'use client';

import {
  adminPlanDtoSchema,
  PLAN_TOOLS,
  planInputSchema,
  RATE_LIMIT_WINDOWS,
  renewalRuleSchema,
  type AdminPlanDto,
} from '@muxai/contracts';
import { Card, CardHeader, formatInteger, formatUsd } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, digits, integer, money, text, type FieldDef, type Values } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { QueryTable } from '@/components/data-table';
import { Status } from '@/components/status';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { useAdminModels } from './models-routes.tsx';

const BASE = '/api/admin/plans';
const optionalMoney = (v: Values, name: string) => (digits(v, name) === '' ? null : money(v, name));

function PlanDialog({ plan }: { plan?: AdminPlanDto }) {
  const t = useTranslations('admin.plans');
  const windows = useTranslations('common.limits.windows');
  const features = useTranslations('common.planTools');
  const models = useAdminModels();
  const rate = (w: string, metric: 'maxRequests' | 'maxTokens') => plan?.rateLimits.find((r) => r.window === w)?.[metric] ?? '';
  const rateFields: FieldDef[] = RATE_LIMIT_WINDOWS.flatMap((w) =>
    (['maxRequests', 'maxTokens'] as const).map((metric) => ({
      name: `${metric}_${w}`,
      label: t(metric, { window: windows(w) }),
      type: 'number' as const,
      visible: (v: Values) => v.limitRates === true,
    })),
  );
  return (
    <ActionDialog
      testId="plan-form"
            trigger={plan ? t('edit') : t('add')}
      triggerProps={plan ? { size: 'sm', variant: 'secondary' } : undefined}
      title={plan ? t('editNamed', { name: plan.name }) : t('add')}
      description={plan ? t('editHint') : undefined}
      submitLabel={t('save')}
      success={t('saved')}
      initial={{
        name: plan?.name ?? '',
        description: plan?.description ?? '',
        monthlyPrice: plan?.monthlyPrice ?? '',
        annualPrice: plan?.annualPrice ?? '',
        seatCount: String(plan?.seatCount ?? ''),
        allowancePerSeat: plan?.allowancePerSeat ?? '',
        apiCreditGrant: plan?.apiCreditGrant ?? '0',
        renewalRule: plan?.renewalRule ?? 'MANUAL',
        restrict: plan !== undefined && plan.allowedModels !== null,
        allowedModels: plan?.allowedModels ?? [],
        tools: plan?.tools ?? [],
        limitRates: (plan?.rateLimits.length ?? 0) > 0,
        ...Object.fromEntries(
          RATE_LIMIT_WINDOWS.flatMap((w) => [
            [`maxRequests_${w}`, String(rate(w, 'maxRequests'))],
            [`maxTokens_${w}`, String(rate(w, 'maxTokens'))],
          ]),
        ),
      }}
      fields={[
        { name: 'name', label: t('name') },
        { name: 'description', label: t('description'), type: 'textarea' },
        { name: 'monthlyPrice', label: t('monthlyPrice'), type: 'money', hint: t('emptyNotSold') },
        { name: 'annualPrice', label: t('annualPrice'), type: 'money', hint: t('emptyNotSold') },
        { name: 'seatCount', label: t('seats'), type: 'number' },
        { name: 'allowancePerSeat', label: t('allowance'), type: 'money' },
        { name: 'apiCreditGrant', label: t('apiCredit'), type: 'money' },
        {
          name: 'renewalRule',
          label: t('renewal'),
          type: 'select',
          options: renewalRuleSchema.options.map((value) => ({ value, label: t(`renewalRules.${value}`) })),
        },
        { name: 'restrict', label: t('restrictModels'), type: 'checkbox' },
        {
          name: 'allowedModels',
          label: t('allowedModels'),
          type: 'multi',
          options: (models.data ?? []).map((m) => ({ value: m.id, label: m.id })),
          visible: (v) => v.restrict === true,
        },
        {
          name: 'tools',
          label: t('tools'),
          hint: t('toolsHint'),
          type: 'multi',
          options: PLAN_TOOLS.map((value) => ({ value, label: features(value) })),
        },
        { name: 'limitRates', label: t('limitRates'), type: 'checkbox' },
        ...rateFields,
      ]}
      toBody={(v) => ({
        name: text(v, 'name'),
        description: text(v, 'description'),
        monthlyPrice: optionalMoney(v, 'monthlyPrice'),
        annualPrice: optionalMoney(v, 'annualPrice'),
        seatCount: integer(v, 'seatCount'),
        allowancePerSeat: money(v, 'allowancePerSeat'),
        apiCreditGrant: money(v, 'apiCreditGrant'),
        renewalRule: v.renewalRule,
        allowedModels: v.restrict ? v.allowedModels : null,
        tools: v.tools,
        rateLimits: v.limitRates
          ? RATE_LIMIT_WINDOWS.map((window) => ({
              window,
              maxRequests: integer(v, `maxRequests_${window}`),
              maxTokens: integer(v, `maxTokens_${window}`),
            })).filter((r) => r.maxRequests !== null || r.maxTokens !== null)
          : [],
      })}
      schema={planInputSchema}
      submit={(body) =>
        plan
          ? apiData(`${BASE}/${plan.id}`, adminPlanDtoSchema, { method: 'PUT', body })
          : apiData(BASE, adminPlanDtoSchema, { method: 'POST', body })
      }
    />
  );
}

export function Plans() {
  const t = useTranslations('admin.plans');
  const locale = useUiLocale();
  const plans = useQuery({ queryKey: ['admin', 'plans'], queryFn: () => apiData(BASE, z.array(adminPlanDtoSchema)) });
  const usd = (value: string | null) => (value === null ? '—' : <bdi>{formatUsd(value, locale)}</bdi>);
  return (
    <Card>
      <CardHeader title={t('title')} actions={<PlanDialog />} />
      <QueryTable
        query={plans}
        label={t('title')}
        empty={t('empty')}
        rowKey={(p) => p.id}
        columns={[
          {
            header: t('name'),
            cell: (p) => (
              <>
                <span className="font-medium">{p.name}</span>
                <span className="block text-xs text-fg-muted">{t('version', { version: formatInteger(p.version, locale) })}</span>
              </>
            ),
          },
          { header: t('monthlyPrice'), cell: (p) => usd(p.monthlyPrice) },
          { header: t('annualPrice'), cell: (p) => usd(p.annualPrice) },
          { header: t('seats'), cell: (p) => formatInteger(p.seatCount, locale) },
          { header: t('allowance'), cell: (p) => usd(p.allowancePerSeat) },
          { header: t('status'), cell: (p) => <Status value={p.active ? 'ACTIVE' : 'ARCHIVED'} /> },
        ]}
        actions={(p) => (
          <>
            <PlanDialog plan={p} />
            <ConfirmButton
              label={p.active ? t('archive') : t('restore')}
              title={p.active ? t('archive') : t('restore')}
              description={p.active ? t('archiveBody') : t('restoreBody')}
              danger={p.active}
              success={t('saved')}
              action={() => apiData(`${BASE}/${p.id}/status`, adminPlanDtoSchema, { method: 'POST', body: { active: !p.active } })}
            />
          </>
        )}
      />
    </Card>
  );
}
