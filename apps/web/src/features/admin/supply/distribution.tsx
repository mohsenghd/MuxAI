'use client';

// How requests would spread over a pool (a dry run that changes nothing), how they really spread, and
// whether a paused account has finished its running requests. Every figure is the server's.
import {
  accountDrainSchema,
  distributionPreviewSchema,
  poolSharesSchema,
  previewDistributionSchema,
  SUPPLY_SURFACES,
  type AccountDrainDto,
  type DistributionPreviewDto,
  type MarginRefusalDto,
  type PoolSharesDto,
  type SupplyPoolDto,
} from '@muxai/contracts';
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Field, formatDateTime, formatInteger, formatPercent, formatUsd, Input, Ltr, normalizeDigits, Select } from '@muxai/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { Activity } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { DataTable } from '@/components/data-table';
import { apiData } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { Absent, isAbsent, Note } from './connection-common.tsx';
import { useRefusalText, useRouteRemedy } from './plan-view.tsx';
import { BASE, options, seg, useAdminModels, useValueLabel, useWorkspaces } from './shared.tsx';

/** Weight 0 is standby; being switched off (`enabled: false`) is a different thing. */
export function WeightText({ weight }: { weight: number | null }) {
  const t = useTranslations('supply-connections.distribution');
  const locale = useUiLocale();
  if (weight === null) return <>—</>;
  if (weight === 0) return <Badge className="max-w-full text-start whitespace-normal" tone="warning">{t('standby')}</Badge>;
  return <>{formatInteger(weight, locale)}</>;
}

function MarginDetail({ margin }: { margin: MarginRefusalDto }) {
  const t = useTranslations('supply-connections.distribution');
  const prices = useTranslations('supply-analytics.prices');
  const locale = useUiLocale();
  const usd = (value: string | null) => (value === null ? t('none') : <Ltr>{formatUsd(value, locale, { precision: 'cost' })}</Ltr>);
  return (
    <span className="grid text-xs text-fg-muted" data-testid="margin-refusal">
      <span>
        {t(`basis.${margin.basis}`)} · {prices.has(margin.unit) ? prices(margin.unit) : margin.unit}
      </span>
      <span>
        {t('planningRate')} {usd(margin.planningRate)}
      </span>
      <span>
        {t('meteredRate')} {usd(margin.meteredRate)}
      </span>
      <span>
        {t('limit')} {usd(margin.limit)}
      </span>
    </span>
  );
}

export function PreviewResult({ preview: p, poolId }: { preview: DistributionPreviewDto; poolId: string }) {
  const t = useTranslations('supply-connections.distribution');
  const label = useValueLabel();
  const refusal = useRefusalText();
  const remedy = useRouteRemedy();
  const locale = useUiLocale();
  const n = (value: number) => formatInteger(value, locale);
  return (
    <div className="grid gap-2" data-testid="distribution-preview">
      <p className="text-sm">
        {t('placed', { requests: n(p.requests), unplaced: n(p.unplaced) })} · {t('measuredAt', { time: formatDateTime(p.measuredAt, locale) })}
      </p>
      {p.marginGuard === 'unknown' && <Note tone="warning">{t('marginUnknown')}</Note>}
      <DataTable
        label={t('preview')}
        rows={p.rows}
        rowKey={(r) => `${r.routeId}:${r.accountId}:${r.poolId}`}
        empty={t('noRows')}
        columns={[
          {
            header: t('source'),
            cell: (r) => (
              <span className="grid justify-items-start gap-1">
                <bdi>{r.accountName ?? r.providerName ?? r.accountId ?? r.providerId}</bdi>
                <span className="text-xs text-fg-muted">{label(r.supplyType)}</span>
                {r.poolId !== poolId && <span className="text-xs text-fg-muted">{t('otherPool')}</span>}
                {r.synthetic && <Badge tone="warning">{t('synthetic')}</Badge>}
              </span>
            ),
          },
          { header: t('requests'), cell: (r) => n(r.requests) },
          { header: t('share'), cell: (r) => formatPercent(r.shareBps, locale) },
          { header: t('beyondBundle'), cell: (r) => (r.beyondBundle > 0 ? <span className="text-warning">{n(r.beyondBundle)}</span> : n(0)) },
          { header: t('weight'), cell: (r) => (r.standby ? <WeightText weight={0} /> : <WeightText weight={r.weight} />) },
          {
            header: t('why'),
            cell: (r) => (
              <span className="grid gap-1">
                {r.excluded && (
                  <>
                    <span className="text-danger">{refusal(r.excluded.reason, r.excluded.clause)}</span>
                    <span className="text-xs">{remedy(r.excluded.reason)}</span>
                    {r.excluded.margin && <MarginDetail margin={r.excluded.margin} />}
                  </>
                )}
                {r.ranOut && (
                  <span className="text-xs text-warning">
                    {t('ranOut', { after: n(r.ranOut.afterRequests), reason: refusal(r.ranOut.reason, null) })}
                  </span>
                )}
                {!r.excluded && !r.ranOut && '—'}
              </span>
            ),
          },
        ]}
      />
      {/* What this dry run does not model, said where its figures are. */}
      <Note>{t('basisNote')}</Note>
    </div>
  );
}

export function DistributionPreview({ pool }: { pool: SupplyPoolDto }) {
  const t = useTranslations('supply-connections.distribution');
  const sim = useTranslations('supply.simulator');
  const message = useErrorMessage();
  const models = useAdminModels();
  const workspaces = useWorkspaces();
  const prefix = useId();
  const [values, setValues] = useState({ modelId: '', workspaceId: '', surface: 'api', inputTokens: '1000', maxOutputTokens: '500' });
  const [invalid, setInvalid] = useState(false);
  const run = useMutation({
    mutationFn: (body: unknown) => apiData(`${BASE}/routing/preview-distribution`, distributionPreviewSchema, { method: 'POST', body }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const whole = (value: string) => (value.trim() === '' ? undefined : Number(normalizeDigits(value)));
    const body = { ...values, inputTokens: whole(values.inputTokens), maxOutputTokens: whole(values.maxOutputTokens), requests: 100 };
    const ok = previewDistributionSchema.safeParse(body).success;
    setInvalid(!ok);
    if (ok) run.mutate(body);
  };
  const served = options(models.data, (m) => m.id, (m) => m.displayName).filter((m) => pool.modelIds === null || pool.modelIds.includes(m.value));
  const select = (name: 'modelId' | 'workspaceId' | 'surface', label: string, choices: { value: string; label: string }[]) => (
    <Field id={`${prefix}-${name}`} label={label}>
      <Select id={`${prefix}-${name}`} value={values[name]} onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))}>
        {name !== 'surface' && <option value="">{sim('choose')}</option>}
        {choices.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
    </Field>
  );
  const number = (name: 'inputTokens' | 'maxOutputTokens', label: string) => (
    <Field id={`${prefix}-${name}`} label={label}>
      <Input id={`${prefix}-${name}`} dir="ltr" inputMode="numeric" value={values[name]} onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))} />
    </Field>
  );
  return (
    <Card>
      <CardHeader title={t('preview')} description={t('nothingSent')} />
      <CardBody className="grid gap-4">
        <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" noValidate onSubmit={submit}>
          {select('modelId', sim('model'), served)}
          {select('workspaceId', sim('workspace'), options(workspaces.data, (w) => w.id, (w) => w.name))}
          {select('surface', sim('surface'), SUPPLY_SURFACES.map((s) => ({ value: s, label: sim(`surfaces.${s}`) })))}
          {number('inputTokens', sim('inputTokens'))}
          {number('maxOutputTokens', sim('outputTokens'))}
          <div className="flex items-end">
            <Button type="submit" data-testid="preview-distribution" loading={run.isPending}>
              {t('preview')}
            </Button>
          </div>
        </form>
        {invalid && (
          <p role="alert" className="text-sm text-danger">
            {t('chooseBoth')}
          </p>
        )}
        {run.error && !invalid &&
          (isAbsent(run.error) ? (
            <Absent error={run.error} />
          ) : (
            <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
              {message(run.error)}
            </p>
          ))}
        {run.data && !invalid && <PreviewResult preview={run.data} poolId={pool.id} />}
      </CardBody>
    </Card>
  );
}

export function SharesTable({ shares }: { shares: PoolSharesDto }) {
  const t = useTranslations('supply-connections.distribution');
  const label = useValueLabel();
  const locale = useUiLocale();
  const percent = (bps: number | null) => (bps === null ? '—' : formatPercent(bps, locale));
  if (shares.observedRequests === 0) return <EmptyState icon={Activity} title={t('noTraffic')} description={t('noTrafficBody')} />;
  return (
    <div className="grid gap-2">
      <p className="text-sm">
        {t('observedOf', { count: formatInteger(shares.observedRequests, locale) })} · {label(shares.policy.strategy)}
      </p>
      {shares.changedAt && <Note tone="warning">{t('changedAt', { time: formatDateTime(shares.changedAt, locale) })}</Note>}
      <DataTable
        label={t('shares')}
        rows={shares.rows}
        rowKey={(r) => r.accountId}
        empty={t('noRows')}
        columns={[
          {
            header: t('source'),
            cell: (r) => (
              <span className="grid justify-items-start gap-1">
                <bdi>{r.accountName ?? r.accountId}</bdi>
                {!r.member && <Badge tone="neutral">{t('notMember')}</Badge>}
                {r.member && !r.receiving && <Badge tone="warning">{t('notReceiving')}</Badge>}
              </span>
            ),
          },
          { header: t('weight'), cell: (r) => <WeightText weight={r.weight} /> },
          { header: t('configured'), cell: (r) => percent(r.configuredShareBps) },
          { header: t('observed'), cell: (r) => `${percent(r.observedShareBps)} (${formatInteger(r.observedRequests, locale)})` },
          { header: t('deviation'), cell: (r) => (r.deviationBps === null ? '—' : <Ltr>{`${r.deviationBps > 0 ? '+' : ''}${formatPercent(r.deviationBps, locale)}`}</Ltr>) },
          { header: t('viaFailover'), cell: (r) => formatInteger(r.viaFailover, locale) },
        ]}
      />
    </div>
  );
}

export function PoolShares({ pool }: { pool: SupplyPoolDto }) {
  const t = useTranslations('supply-connections.distribution');
  const models = useAdminModels();
  const [hours, setHours] = useState('24');
  const [modelId, setModelId] = useState('');
  const query = useQuery({
    queryKey: ['admin', 'supply', 'shares', pool.id, hours, modelId],
    queryFn: () => {
      const search = new URLSearchParams({ hours, ...(modelId ? { modelId } : {}) });
      return apiData(`${BASE}/routing/pools/${seg(pool.id)}/shares?${search}`, poolSharesSchema);
    },
    retry: false,
  });
  return (
    <Card>
      <CardHeader title={t('shares')} description={t('sharesHint')} />
      <CardBody className="grid gap-3">
        <div className="flex flex-wrap gap-2">
          <Select className="w-auto" aria-label={t('period')} value={hours} onChange={(e) => setHours(e.target.value)}>
            {['1', '24', '168', '720'].map((h) => (
              <option key={h} value={h}>
                {t(`hours.${h}`)}
              </option>
            ))}
          </Select>
          <Select className="w-auto max-w-full" aria-label={t('model')} value={modelId} onChange={(e) => setModelId(e.target.value)}>
            <option value="">{t('allModels')}</option>
            {models.data?.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
              </option>
            ))}
          </Select>
        </div>
        {query.error ? <Absent error={query.error} retry={() => void query.refetch()} /> : !query.data ? <Note>{t('reading')}</Note> : <SharesTable shares={query.data} />}
      </CardBody>
    </Card>
  );
}

/** Which members are stopped and whether their running requests have ended. */
export const useDrain = (poolId: string) =>
  useQuery({
    queryKey: ['admin', 'supply', 'drain', poolId],
    queryFn: () => apiData(`${BASE}/routing/drain?poolId=${seg(poolId)}`, z.array(accountDrainSchema)),
    retry: false,
    // Asked again while something is still running on a stopped account.
    refetchInterval: (query) => (query.state.data?.some((a) => !a.selectable && !a.drained) ? 5_000 : false),
  });

export function DrainText({ drain }: { drain: AccountDrainDto | undefined }) {
  const t = useTranslations('supply-connections.distribution');
  const locale = useUiLocale();
  if (!drain) return <span className="text-fg-muted">{t('drainUnknown')}</span>;
  if (drain.selectable) return <Badge tone="success">{t('selectable')}</Badge>;
  return (
    <span className="grid justify-items-start gap-1" data-testid="drain">
      <Badge className="max-w-full text-start whitespace-normal" tone="warning">
        {drain.drained ? t('drained') : drain.inFlight === null ? t('stoppingUnknown') : t('stopping', { count: formatInteger(drain.inFlight, locale) })}
      </Badge>
      <span className="text-xs text-fg-muted">{drain.stoppedBy.map((c) => t(`stoppedBy.${c}`)).join(' · ')}</span>
    </span>
  );
}
