'use client';

// Margin breaches and the procurement plan. Both are read-only: nothing here changes a price,
// disables a source, buys or renews.
import {
  supplyMarginBreachesSchema,
  supplyProcurementPlanQuerySchema,
  supplyProcurementPlanSchema,
  type SupplyMarginBreachDto,
  type SupplyProcurementPlanDto,
} from '@muxai/contracts';
import { Badge, Button, Card, CardBody, CardHeader, Field, formatDateTime, formatInteger, formatPercent, formatUsd, Input, Ltr, normalizeDigits } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { Stats } from '@/components/stat';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { ProfitBasis } from '../supply-analytics/marks.tsx';
import { BASE, useAccountOptions, useAdminModels, useValueLabel, useWorkspaces } from './shared.tsx';
import { orUnavailable } from './unavailable.tsx';

export function MarginBreaches() {
  const t = useTranslations('supply.margin');
  const locale = useUiLocale();
  const models = useAdminModels();
  const workspaces = useWorkspaces();
  // The same names as the economics lists use.
  const priceName = useTranslations('supply-analytics.prices');
  const query = useQuery({ queryKey: ['admin', 'supply', 'margin-breaches'], queryFn: () => apiData(`${BASE}/margin/breaches`, supplyMarginBreachesSchema), retry: false });
  const usd = (value: string) => <Ltr>{formatUsd(value, locale, { precision: 'cost' })}</Ltr>;
  const table = (title: string, hint: string, rows: SupplyMarginBreachDto[], empty: string) => (
        <Card>
          <CardHeader title={title} description={hint} />
          <DataTable
            label={title}
            rows={rows}
            rowKey={(b) => `${b.accountId}:${b.modelId}`}
            empty={empty}
            columns={[
              { header: t('account'), cell: (b) => <bdi>{b.accountName ?? b.accountId}</bdi> },
              { header: t('model'), cell: (b) => (
                  <span className="grid justify-items-start gap-1">
                    <bdi>{models.data?.find((m) => m.id === b.modelId)?.displayName ?? b.modelId}</bdi>
                    {b.overflowRate && <Badge tone="warning">{t('overflowRate')}</Badge>}
                  </span>
                ),
              },
              {
                header: t('prices'),
                cell: (b) => (
                  <ul className="grid gap-2">
                    {b.prices.map((p) => (
                      <li key={`${p.scope}:${p.workspaceId}`}>
                        <span className="font-medium">
                          {t(`scopes.${p.scope}`)}
                          {p.workspaceId && <bdi className="ms-1">{workspaces.data?.find((w) => w.id === p.workspaceId)?.name ?? p.workspaceId}</bdi>}
                        </span>
                        <span className="block text-xs text-fg-muted">{t('target', { margin: formatPercent(p.targetMarginBps, locale) })}</span>
                        {p.dimensions.map((d) => (
                          <span key={d.dimension} className="block text-xs">
                            {priceName.has(d.dimension) ? priceName(d.dimension) : <Ltr>{d.dimension}</Ltr>}: {usd(d.unitCost)} {t('above')} {usd(d.maximumUnitCost)}
                          </span>
                        ))}
                      </li>
                    ))}
                  </ul>
                ),
              },
            ]}
          />
        </Card>
  );
  return orUnavailable(
    query.error,
    <QueryState query={query}>
      {(data) => (
        <div className="grid gap-4">
          {table(t('title'), t('hint', { time: formatDateTime(data.checkedAt, locale) }), data.breaches, t('empty'))}
          {data.warnings && table(t('warningsTitle'), t('warningsHint'), data.warnings, t('noWarnings'))}
        </div>
      )}
    </QueryState>,
  );
}

type Measured = SupplyProcurementPlanDto['groups'][number]['recommendation']['inputs']['reliability'];

/** What was measured per account. It informs the operator and is part of no figure above. */
function Reliability({ accountIds, measured }: { accountIds: string[]; measured: Measured | undefined }) {
  const t = useTranslations('supply.procurement.reliability');
  const locale = useUiLocale();
  const accounts = useAccountOptions();
  if (!measured || measured.status === 'NOT_AVAILABLE') return <p className="text-sm text-fg-muted">{t('notAvailable')}</p>;
  const rows = accountIds.map((id) => ({ id, figures: measured.accounts.find((a) => a.accountId === id) }));
  const none = <span className="text-fg-muted">{t('noData')}</span>;
  return (
    <div className="grid gap-1">
      <h4 className="font-medium">{t('title')}</h4>
      <p className="text-xs text-fg-muted">{t('hint')}</p>
      <DataTable
        label={t('title')}
        rows={rows}
        rowKey={(r) => r.id}
        empty={t('noData')}
        columns={[
          { header: t('account'), cell: (r) => <bdi>{accounts.data?.find((a) => a.id === r.id)?.displayName ?? r.id}</bdi> },
          {
            header: t('errorRate'),
            cell: ({ figures: f }) =>
              f === undefined || f.errorRateBps === null
                ? none
                : t('rate', { rate: formatPercent(f.errorRateBps, locale), failures: formatInteger(f.failures, locale), attempts: formatInteger(f.attempts, locale) }),
          },
          {
            header: t('latency'),
            cell: ({ figures: f }) => (f === undefined || f.averageLatencyMs === null ? none : t('ms', { ms: formatInteger(f.averageLatencyMs, locale) })),
          },
          // Absent from the list also means no open incident.
          { header: t('incidents'), cell: ({ figures: f }) => formatInteger(f?.openIncidents ?? 0, locale) },
        ]}
      />
    </div>
  );
}

function Plan({ plan }: { plan: SupplyProcurementPlanDto }) {
  const t = useTranslations('supply.procurement');
  const label = useValueLabel();
  const locale = useUiLocale();
  const n = (value: string | number | null) => (value === null ? t('unknown') : formatInteger(value, locale));
  const usd = (value: string | null) => (value === null ? t('unknown') : <Ltr>{formatUsd(value, locale)}</Ltr>);
  return (
    <div className="grid gap-4">
      <Stats
        items={[
          [t('budget'), usd(plan.renewals.requiredBudget)],
          [t('unknownCosts'), n(plan.renewals.unknownCosts)],
          [t('ending'), n(plan.renewals.items.length)],
        ]}
      />
      <Card>
        <CardHeader title={t('renewals')} />
        <DataTable
          label={t('renewals')}
          rows={plan.renewals.items}
          rowKey={(r) => r.termId}
          empty={t('noRenewals')}
          columns={[
            { header: t('account'), cell: (r) => <bdi>{r.accountName}</bdi> },
            { header: t('ends'), cell: (r) => formatDateTime(r.endsAt, locale) },
            { header: t('daysLeft'), cell: (r) => n(r.daysRemaining) },
            { header: t('expectedCost'), cell: (r) => usd(r.expectedCost) },
          ]}
        />
      </Card>
      {plan.groups.length === 0 && <p className="text-fg-muted">{t('noGroups')}</p>}
      {plan.groups.map((g) => (
        <Card key={`${g.supplierId}:${g.planId}:${g.unit}`}>
          <CardHeader
            title={`${g.supplierName} — ${g.planName ?? t('noPlan')}`}
            description={g.unit ? `${label(g.unit)} · ${t('accounts', { count: n(g.accountIds.length) })}` : t('noUnit')}
          />
          <CardBody className="grid gap-3">
            <p className="flex flex-wrap items-center gap-2">
              <Badge tone="neutral">{t('advice')}</Badge>
              <span className="font-medium">
                {g.recommendation.quantity === null
                  ? t(`unavailable.${g.recommendation.unavailable ?? 'NOT_ENOUGH_DATA'}`)
                  : t('quantity', { count: n(g.recommendation.quantity) })}
              </span>
              {g.recommendation.expectedCost !== null && <span>{usd(g.recommendation.expectedCost)}</span>}
            </p>
            <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
              {(
                [
                  [t('averageDaily'), n(g.forecast.averageDailyUnits)],
                  [t('demand'), n(g.forecast.demandUnits)],
                  [t('available'), n(g.forecast.availableUnits)],
                  [t('shortage'), n(g.forecast.shortageUnits)],
                  [t('unused'), n(g.forecast.unusedUnits)],
                  [t('observedDays'), n(g.recommendation.inputs.observedDays)],
                  [t('authorized'), n(g.recommendation.inputs.authorizedAccounts)],
                  [t('expense'), usd(g.history.recognizedExpense)],
                  [t('revenue'), usd(g.history.attributedNetRevenue)],
                  [t('profit'), usd(g.history.grossProfit)],
                  [t('subscriptionCost'), usd(g.comparison.subscriptionCost)],
                  [t('meteredCost'), usd(g.comparison.meteredCost)],
                ] as const
              ).map(([name, value]) => (
                <div key={name} className="contents">
                  <dt className="text-fg-muted">{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <Reliability accountIds={g.accountIds} measured={g.recommendation.inputs.reliability} />
            <ProfitBasis basis={g.history.grossProfitBasis} pending={g.history.pendingCostRecords} />
          </CardBody>
        </Card>
      ))}
    </div>
  );
}

export function ProcurementPlan() {
  const t = useTranslations('supply.procurement');
  const tc = useTranslations('common');
  const [typed, setTyped] = useState({ horizonDays: '30', reserve: '20' });
  const [applied, setApplied] = useState({ horizonDays: 30, reserveBps: 2000 });
  const [invalid, setInvalid] = useState(false);
  const query = useQuery({
    queryKey: ['admin', 'supply', 'procurement', applied],
    queryFn: () => apiData(`${BASE}/procurement/plan?horizonDays=${applied.horizonDays}&reserveBps=${applied.reserveBps}`, supplyProcurementPlanSchema),
    retry: false,
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const reserve = normalizeDigits(typed.reserve).trim();
    const parsed = supplyProcurementPlanQuerySchema.safeParse({
      horizonDays: normalizeDigits(typed.horizonDays).trim(),
      reserveBps: /^\d{1,3}$/.test(reserve) ? Number(reserve) * 100 : Number.NaN,
    });
    setInvalid(!parsed.success);
    if (!parsed.success) return;
    if (parsed.data.horizonDays === applied.horizonDays && parsed.data.reserveBps === applied.reserveBps) void query.refetch();
    else setApplied(parsed.data);
  };
  return (
    <div className="grid gap-4">
      <p className="rounded-md bg-surface-muted px-3 py-2 text-sm">{t('adviceOnly')}</p>
      <form className="flex flex-wrap items-end gap-3" noValidate onSubmit={submit}>
        <Field id="plan-horizon" label={t('horizon')}>
          <Input id="plan-horizon" dir="ltr" inputMode="numeric" className="w-32" value={typed.horizonDays} onChange={(e) => setTyped((v) => ({ ...v, horizonDays: e.target.value }))} />
        </Field>
        <Field id="plan-reserve" label={t('reserve')}>
          <Input id="plan-reserve" dir="ltr" inputMode="numeric" className="w-32" value={typed.reserve} onChange={(e) => setTyped((v) => ({ ...v, reserve: e.target.value }))} />
        </Field>
        <Button type="submit" variant="secondary" loading={query.isFetching}>
          {t('recalculate')}
        </Button>
        {invalid && (
          <p role="alert" className="text-danger">
            {tc('invalidInput')}
          </p>
        )}
      </form>
      {orUnavailable(query.error, <QueryState query={query}>{(plan) => <Plan plan={plan} />}</QueryState>)}
    </div>
  );
}
