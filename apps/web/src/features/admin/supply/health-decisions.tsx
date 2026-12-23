'use client';

import {
  routingDecisionSchema,
  ROUTING_OUTCOMES,
  supplySourceHealthSchema,
  type RoutingDecisionDto,
  type SupplySourceHealthDto,
} from '@muxai/contracts';
import { Badge, Card, CardBody, CardHeader, formatDateTime, formatInteger, formatPercent, Ltr, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { PagedTable, QueryTable } from '@/components/data-table';
import { ViewDialog } from '@/components/view-dialog';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { PlanningRateLink } from './planning-rate-link.tsx';
import { useRefusalText } from './plan-view.tsx';
import { BASE, SupplyStatus, useAccountOptions, useAdminModels, useValueLabel } from './shared.tsx';
import { orUnavailable } from './unavailable.tsx';

/** What the router knows about each account behind a capacity route. */
export function SourceHealth() {
  const t = useTranslations('supply.health');
  const label = useValueLabel();
  const refusal = useRefusalText();
  const locale = useUiLocale();
  const n = (value: number) => formatInteger(value, locale);
  const query = useQuery({ queryKey: ['admin', 'supply', 'health'], queryFn: () => apiData(`${BASE}/health`, z.array(supplySourceHealthSchema)), retry: false });
  return orUnavailable(
    query.error,
    <Card>
      <CardHeader title={t('title')} description={t('hint')} />
      <QueryTable<SupplySourceHealthDto>
        label={t('title')}
        query={query}
        empty={t('empty')}
        rowKey={(h) => h.accountId}
        columns={[
          {
            header: t('account'),
            cell: (h) => (
              <>
                <bdi>{h.accountName}</bdi>
                {h.synthetic && <Badge tone="warning" className="ms-2">{t('synthetic')}</Badge>}
              </>
            ),
          },
          {
            header: t('state'),
            cell: (h) => (
              <span className="grid justify-items-start gap-1">
                <SupplyStatus value={h.state} />
                <Badge tone={h.breaker === 'closed' ? 'success' : h.breaker === 'open' ? 'danger' : 'warning'}>{t(`breaker.${h.breaker}`)}</Badge>
                {h.pausedUntil && <span className="text-xs">{t('pausedUntil', { time: formatDateTime(h.pausedUntil, locale) })}</span>}
              </span>
            ),
          },
          { header: t('authentication'), cell: (h) => t(`auth.${h.authentication}`) },
          {
            header: t('lastHour'),
            cell: (h) => (
              <>
                {t('failuresOf', { failures: n(h.failures), attempts: n(h.attempts) })}
                {h.errorRateBps !== null && <span className="block text-xs text-fg-muted">{formatPercent(h.errorRateBps, locale)}</span>}
                {h.lastFailureClass && <span className="block text-xs text-fg-muted">{label(h.lastFailureClass)}</span>}
              </>
            ),
          },
          {
            header: t('capacity'),
            cell: (h) =>
              h.capacity === null ? (
                t('unknown')
              ) : (
                <>
                  {h.capacity.admits ? t('admits') : h.capacity.reason ? refusal(h.capacity.reason, null) : t('refuses')}
                  <span className="block text-xs text-fg-muted">
                    {h.capacity.utilizationBps === null ? t('unknown') : formatPercent(h.capacity.utilizationBps, locale)} · {label(`confidence_${h.capacity.confidence}`)}
                  </span>
                  {h.capacity.holds > 0 && <span className="block text-xs text-warning">{t('holds', { count: n(h.capacity.holds) })}</span>}
                </>
              ),
          },
          {
            header: t('agreement'),
            cell: (h) => (h.agreement === null ? t('unknown') : <Badge tone={h.agreement.valid ? 'success' : 'danger'}>{h.agreement.valid ? t('valid') : t('invalid')}</Badge>),
          },
          { header: t('incidents'), cell: (h) => n(h.openIncidents) },
        ]}
      />
    </Card>,
  );
}

/** Recorded routing decisions: what was considered and why each source was passed over. */
export function Decisions() {
  const t = useTranslations('supply.decisions');
  const refusal = useRefusalText();
  const label = useValueLabel();
  const locale = useUiLocale();
  const models = useAdminModels();
  const accounts = useAccountOptions();
  const [outcome, setOutcome] = useState('');
  const account = (id: string | null, fallback: string) => accounts.data?.find((a) => a.id === id)?.displayName ?? id ?? fallback;
  const probe = useQuery({
    queryKey: ['admin', 'supply', 'decisions-probe'],
    queryFn: () => apiPage(`${BASE}/routing/decisions`, routingDecisionSchema, { limit: 1 }),
    retry: false,
  });
  return orUnavailable(
    probe.error,
    <Card>
      <CardHeader
        title={t('title')}
        description={t('hint')}
        actions={
          <Select className="w-auto" aria-label={t('outcome')} value={outcome} onChange={(e) => setOutcome(e.target.value)}>
            <option value="">{t('allOutcomes')}</option>
            {ROUTING_OUTCOMES.map((o) => (
              <option key={o} value={o}>
                {t(`outcomes.${o}`)}
              </option>
            ))}
          </Select>
        }
      />
      <PagedTable<RoutingDecisionDto>
        label={t('title')}
        queryKey={['admin', 'supply', 'decisions', outcome]}
        fetchPage={(cursor) => apiPage(`${BASE}/routing/decisions`, routingDecisionSchema, { cursor, outcome: outcome || undefined })}
        empty={t('empty')}
        rowKey={(d) => d.id}
        columns={[
          { header: t('time'), cell: (d) => formatDateTime(d.createdAt, locale) },
          { header: t('request'), cell: (d) => <Ltr className="text-xs break-all">{d.requestId}</Ltr> },
          { header: t('model'), cell: (d) => <bdi>{models.data?.find((m) => m.id === d.modelId)?.displayName ?? d.modelId}</bdi> },
          { header: t('outcome'), cell: (d) => <Badge tone={d.outcome === 'SERVED' ? 'success' : 'danger'}>{t(`outcomes.${d.outcome}`)}</Badge> },
          { header: t('chosen'), cell: (d) => (d.chosen ? <bdi>{account(d.chosen.accountId, t('providerSupply'))}</bdi> : '—') },
          { header: t('attempts'), cell: (d) => t('attemptsOf', { attempts: formatInteger(d.attempts, locale), failovers: formatInteger(d.failovers, locale) }) },
        ]}
        actions={(d) => (
          <ViewDialog trigger={t('candidates')} title={t('candidates')}>
            <CardBody className="grid gap-2 p-0">
              <p className="text-sm">{t('policy', { strategy: label(d.modelPolicy.strategy) })}</p>
              <ul className="divide-y divide-border">
                {d.candidates.map((c) => (
                  <li key={`${c.routeId}:${c.accountId}`} className="grid gap-1 py-2 text-sm">
                    <bdi className="font-medium">{account(c.accountId, c.providerId)}</bdi>
                    <span>
                      {c.eligible ? t('eligible', { rank: formatInteger(c.rank ?? 0, locale) }) : c.reason ? refusal(c.reason, c.clause) : t('notEligible')}
                    </span>
                    {c.skipped && <span className="text-fg-muted">{t('skipped', { reason: refusal(c.skipped, null) })}</span>}
                    {(c.reason === 'cost_unknown' || c.skipped === 'cost_unknown') && c.accountId && <PlanningRateLink accountId={c.accountId} />}
                  </li>
                ))}
              </ul>
              {d.omitted > 0 && <p className="text-xs text-fg-muted">{t('omitted', { count: formatInteger(d.omitted, locale) })}</p>}
            </CardBody>
          </ViewDialog>
        )}
      />
    </Card>,
  );
}
