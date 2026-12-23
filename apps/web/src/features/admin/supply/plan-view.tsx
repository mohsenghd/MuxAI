'use client';

import type { RoutingPlanDto } from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger, formatPercent } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { DataTable } from '@/components/data-table';
import { useUiLocale } from '@/lib/locale';
import { PlanningRateLink } from './planning-rate-link.tsx';
import { useValueLabel } from './shared.tsx';

/** Why a source is not used, with the agreement clause behind it. */
export function useRefusalText() {
  const t = useTranslations('supply.refusals');
  const clauses = useTranslations('supply.clauses');
  return (reason: string, clause: string | null): string => {
    const text = t.has(reason) ? t(reason) : reason;
    return clause ? t('withClause', { reason: text, clause: clauses.has(clause) ? clauses(clause) : clause }) : text;
  };
}

/** A predicted or recorded routing order, ineligible sources last. */
export function PlanView({ plan }: { plan: RoutingPlanDto }) {
  const t = useTranslations('supply.plan');
  const label = useValueLabel();
  const refusal = useRefusalText();
  const locale = useUiLocale();
  const n = (value: number) => formatInteger(value, locale);
  const name = (c: { accountName: string | null; providerName: string | null; accountId: string | null; providerId: string }) =>
    c.accountName ?? c.providerName ?? c.accountId ?? c.providerId;
  return (
    <div className="grid gap-3" data-testid="routing-plan">
      <p className="flex flex-wrap items-center gap-2">
        <Badge tone={plan.routable ? 'success' : 'danger'}>{plan.routable ? t('routable') : t('notRoutable')}</Badge>
        <span className="text-sm">{t('modelPolicy', { strategy: label(plan.modelPolicy.strategy) })}</span>
        {plan.poolPolicies.map((p) => (
          <span key={p.poolId} className="text-sm text-fg-muted">
            {t('poolPolicy', { strategy: label(p.strategy) })}
          </span>
        ))}
      </p>
      {plan.marginGuard === 'unknown' && <p className="text-sm text-warning">{t('marginUnknown')}</p>}
      <DataTable
        label={t('candidates')}
        rows={plan.candidates}
        rowKey={(c) => `${c.routeId}:${c.accountId}:${c.poolId}`}
        empty={t('noCandidates')}
        columns={[
          {
            header: t('source'),
            cell: (c) => (
              <span className="grid justify-items-start gap-1">
                <bdi>{name(c)}</bdi>
                <span className="text-xs text-fg-muted">{label(c.supplyType)}</span>
                {c.synthetic && <Badge tone="warning">{t('synthetic')}</Badge>}
              </span>
            ),
          },
          {
            header: t('verdict'),
            cell: (c) =>
              c.eligible ? (
                <span className="grid justify-items-start gap-1">
                  <Badge tone="success">{c.rank === null ? t('eligible') : t('rank', { rank: n(c.rank) })}</Badge>
                  {c.score !== null && <span className="text-xs text-fg-muted">{t('score', { score: n(Math.round(c.score)) })}</span>}
                </span>
              ) : (
                <span className="grid justify-items-start gap-1">
                  <span className="text-danger">{refusal(c.reason ?? 'disabled', c.clause)}</span>
                  {c.reason === 'cost_unknown' && c.accountId && <PlanningRateLink accountId={c.accountId} />}
                </span>
              ),
          },
          {
            header: t('measured'),
            cell: (c) => (
              <ul className="text-xs">
                <li>{t('utilization', { value: c.utilizationBps === null ? t('unknown') : formatPercent(c.utilizationBps, locale) })}</li>
                <li>{t('remaining', { value: c.remainingRequests === null ? t('unknown') : n(c.remainingRequests) })}</li>
                <li>{t('inFlight', { value: n(c.inFlight) })}</li>
                <li>{t('latency', { value: c.latencyMs === null ? t('unknown') : n(c.latencyMs) })}</li>
                <li>{t('failures', { failures: n(c.recentFailures), attempts: n(c.recentAttempts) })}</li>
                {c.termEndsAt && <li>{t('termEnds', { time: formatDateTime(c.termEndsAt, locale) })}</li>}
              </ul>
            ),
          },
        ]}
      />
      {plan.distribution.length > 0 && (
        <div className="text-sm">
          <p className="font-medium">{t('distribution')}</p>
          <ul>
            {plan.distribution.map((d) => (
              <li key={`${d.poolId}:${d.accountId}`}>
                <bdi>{plan.candidates.find((c) => c.accountId === d.accountId)?.accountName ?? d.accountId}</bdi>: {n(d.requests)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
