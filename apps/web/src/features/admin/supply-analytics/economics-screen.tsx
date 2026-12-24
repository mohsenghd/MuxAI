'use client';

import { supplyMarginBreachesSchema, type SupplyEconomicsRowDto, type SupplyMarginBreachDto } from '@muxai/contracts';
import { Badge, Card, CardBody, CardHeader, formatDateTime, formatInteger, Ltr, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { DataTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { NotInService, overviewSchema } from '../supply/overview-screen.tsx';
import { BASE, useAdminModels, useValueLabel } from '../supply/shared.tsx';
import { AccountEconomics } from './account-economics.tsx';
import { KEY, SUMMARY_GROUPS, useAccounts, useSummary, useSyntheticAccounts, type SummaryGroup } from './data.ts';
import { Amount, CapacityDifferences, EstimateBox, NotYetRecognized, Percent, ProfitBasis, RangePicker, SourceMark, Stat, Stats, SyntheticBadge, SyntheticNotice, Unknown, UnknownAttempts, useRange } from './marks.tsx';

export function Totals() {
  const t = useTranslations('supply-analytics.economics');
  const tl = useTranslations('supply-analytics.lines');
  const locale = useUiLocale();
  const range = useRange('month');
  const [groupBy, setGroupBy] = useState<SummaryGroup>('supplier');
  const synthetic = useSyntheticAccounts();
  const query = useSummary(groupBy, range.interval);
  return (
    <Card>
      <CardHeader title={t('overall')} description={t('overallHint')} />
      <CardBody className="grid grid-cols-1 gap-4">
        <RangePicker state={range} />
        <label className="grid max-w-sm gap-1 text-sm">
          {t('groupBy')}
          <Select value={groupBy} onChange={(e) => setGroupBy(e.target.value as SummaryGroup)}>
            {SUMMARY_GROUPS.map((g) => (
              <option key={g} value={g}>
                {t(`groups.${g}`)}
              </option>
            ))}
          </Select>
        </label>
        {range.interval && (
          <QueryState query={query}>
            {({ totals, rows, capacityComparison }) => {
              const margin = <Percent bps={totals.grossMarginBps} reason={totals.pendingCostRecords > 0 ? t('whyPending') : t('whyNoRevenue')} />;
              return (
                <div className="grid grid-cols-1 gap-4">
                  <Stats>
                    <Stat label={t('procurementPaid')}><Amount value={totals.procurementPaid} /></Stat>
                    <Stat label={t('purchaseCost')}><Amount value={totals.purchaseCost} /></Stat>
                    <Stat label={t('landedCost')}><Amount value={totals.landedCost} /></Stat>
                    <Stat label={t('recognized')}>
                      <Amount value={totals.recognizedExpense} />
                      <NotYetRecognized recognized={totals.recognizedExpense} paid={totals.purchaseCost} />
                    </Stat>
                    <Stat label={t('incremental')}><Amount value={totals.incrementalExpense} /></Stat>
                    <Stat label={t('revenue')}><Amount value={totals.attributedNetRevenue} /></Stat>
                    <Stat label={t('grossProfit')}>
                      <Amount value={totals.grossProfit} />
                      <ProfitBasis basis={totals.grossProfitBasis} pending={totals.pendingCostRecords} />
                    </Stat>
                    <Stat label={t('grossMargin')}>{margin}</Stat>
                    <Stat label={t('costPerMillion')}><Amount value={totals.costPerMillionTokens} reason={t('whyNoTokens')} /></Stat>
                    <Stat label={t('revenuePerMillion')}><Amount value={totals.revenuePerMillionTokens} reason={t('whyNoTokens')} /></Stat>
                    <Stat label={t('tokens')}>
                      {formatInteger(totals.consumedTokens, locale)}
                      <span className="block font-normal">
                        <SourceMark source={totals.usageSource} confidence={totals.confidence} />
                        <UnknownAttempts count={totals.unknownUsageAttempts} />
                      </span>
                    </Stat>
                    <Stat label={t('pending')}>{formatInteger(totals.pendingCostRecords, locale)}</Stat>
                    <Stat label={t('promo')}><Amount value={totals.promoUsage} /></Stat>
                    <Stat label={t('subscriptionValue')}><Amount value={totals.subscriptionUsageValue} /></Stat>
                  </Stats>
                  <p className="text-xs text-fg-muted">{t('costScope')}</p>
                  <CapacityDifferences comparison={capacityComparison} />
                  <DataTable<SupplyEconomicsRowDto>
                    label={t('breakdown')}
                    rows={rows}
                    rowKey={(r) => `${r.line}:${r.key}`}
                    empty={t('noRows')}
                    columns={[
                      {
                        header: t(`groups.${groupBy}`),
                        cell: (r) => (
                          <span>
                            <bdi>{r.line === 'GROUP' ? (r.label ?? r.key) : tl(r.line)}</bdi>{' '}
                            {groupBy === 'account' && r.key && synthetic.has(r.key) && <SyntheticBadge />}
                          </span>
                        ),
                      },
                      { header: t('procurementPaid'), cell: (r) => <Amount value={r.procurementPaid} /> },
                      {
                        header: t('expense'),
                        cell: (r) => (
                          <span className="grid">
                            <span>{t('recognized')}: <Amount value={r.recognizedExpense} /></span>
                            <NotYetRecognized recognized={r.recognizedExpense} paid={r.procurementPaid} />
                            <span>{t('incremental')}: <Amount value={r.incrementalExpense} /></span>
                          </span>
                        ),
                      },
                      { header: t('revenue'), cell: (r) => <Amount value={r.attributedNetRevenue} /> },
                      {
                        header: t('grossProfit'),
                        cell: (r) => (
                          <span className="grid">
                            <Amount value={r.grossProfit} />
                            <span>
                              {t('grossMargin')}: <Percent bps={r.grossMarginBps} reason={r.pendingCostRecords > 0 ? t('whyPending') : t('whyNoRevenue')} />
                            </span>
                            <ProfitBasis basis={r.grossProfitBasis} pending={r.pendingCostRecords} />
                            {r.pendingCostRecords > 0 && <span className="text-xs">{t('pending')}: {formatInteger(r.pendingCostRecords, locale)}</span>}
                          </span>
                        ),
                      },
                      {
                        header: t('tokens'),
                        cell: (r) => (
                          <span className="grid justify-items-start gap-1">
                            <Ltr>{formatInteger(r.consumedTokens, locale)}</Ltr>
                            <SourceMark source={r.usageSource} confidence={r.confidence} />
                            <UnknownAttempts count={r.unknownUsageAttempts} />
                          </span>
                        ),
                      },
                      {
                        header: t('perMillion'),
                        cell: (r) => (
                          <span className="grid">
                            <span>{t('cost')}: <Amount value={r.costPerMillionTokens} reason={t('whyNoTokens')} /></span>
                            <span>{t('revenueShort')}: <Amount value={r.revenuePerMillionTokens} reason={t('whyNoTokens')} /></span>
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>
              );
            }}
          </QueryState>
        )}
      </CardBody>
    </Card>
  );
}

export function Capacity() {
  const t = useTranslations('supply-analytics.economics');
  const label = useValueLabel();
  const locale = useUiLocale();
  const query = useQuery({ queryKey: [...KEY, 'overview'], queryFn: () => apiData(`${BASE}/overview`, overviewSchema), retry: false });
  return (
    <Card>
      <CardHeader title={t('capacityTitle')} description={t('capacityHint')} />
      <CardBody>
        <QueryState query={query}>
          {({ accounts, capacity, forecast }) => (
            <div className="grid grid-cols-1 gap-4">
              <NotInService rows={accounts.notInService} list />
              {capacity === null ? (
                <Unknown reason={t('noCapacityAnswer')} />
              ) : (
                <>
                  {capacity.byUnit.length === 0 && <p className="text-fg-muted">{t('noCapacity')}</p>}
                  {capacity.byUnit.map((u) => (
                    <div key={u.unit} className="grid grid-cols-1 gap-2">
                      <h3 className="font-medium">{`${label(u.unit)} · ${t('accountsCount', { count: formatInteger(u.accounts, locale) })}`}</h3>
                      <div>
                        <SourceMark source={u.usageSource} confidence={u.confidence} />
                      </div>
                      <Stats>
                        <Stat label={t('allowance')}>{formatInteger(u.allowance, locale)}</Stat>
                        <Stat label={t('consumed')}>{formatInteger(u.consumed, locale)}</Stat>
                        <Stat label={t('reserved')}>{formatInteger(u.reserved, locale)}</Stat>
                        <Stat label={t('remaining')}>{formatInteger(u.available, locale)}</Stat>
                        <Stat label={t('utilized')}><Percent bps={u.utilizationBps} /></Stat>
                      </Stats>
                    </div>
                  ))}
                  {capacity.accountsWithoutQuota > 0 && <p className="text-sm">{t('withoutQuota', { count: formatInteger(capacity.accountsWithoutQuota, locale) })}</p>}
                </>
              )}
              {forecast.capacityReserve.length > 0 && (
                <EstimateBox title={t('coverTitle')} badge={t('forecastBadge')}>
                  <ul className="grid gap-1 text-sm">
                    {forecast.capacityReserve.map((r) => (
                      <li key={r.unit}>
                        {`${label(r.unit)}: `}
                        {r.daysOfCover === null ? <Unknown /> : t('days', { count: formatInteger(r.daysOfCover, locale) })}
                      </li>
                    ))}
                  </ul>
                </EstimateBox>
              )}
            </div>
          )}
        </QueryState>
      </CardBody>
    </Card>
  );
}

export function PerAccount() {
  const t = useTranslations('supply-analytics.economics');
  const tc = useTranslations('supply-analytics.common');
  const accounts = useAccounts();
  const synthetic = useSyntheticAccounts();
  // `?account=<id>` opens that account here, so links (also ones on this page) can point at its planning rate.
  const linked = useSearchParams()?.get('account') ?? '';
  const [picked, setPicked] = useState(linked);
  const card = useRef<HTMLDivElement>(null);
  const found = accounts.data !== undefined;
  useEffect(() => {
    if (!linked) return;
    setPicked(linked);
    if (!found) return;
    card.current?.scrollIntoView?.();
    // Used up, so that the next click on a link is a change again, even for the same account.
    const url = new URL(window.location.href);
    url.searchParams.delete('account');
    window.history.replaceState(null, '', url);
  }, [linked, found]);
  return (
    <div ref={card}>
      <Card>
        <CardHeader title={t('perAccount')} description={t('perAccountHint')} />
        <CardBody className="grid grid-cols-1 gap-4">
          <QueryState query={accounts}>
            {({ rows, more }) => {
              const id = picked || rows[0]?.id;
              if (!id) return <p className="text-fg-muted">{t('noAccounts')}</p>;
              return (
                <div className="grid grid-cols-1 gap-4">
                  <label className="grid max-w-sm gap-1 text-sm">
                    {t('account')}
                    <Select value={id} onChange={(e) => setPicked(e.target.value)}>
                      {rows.map((a) => (
                        <option key={a.id} value={a.id}>
                          {synthetic.has(a.id) ? `${a.displayName} (${tc('synthetic')})` : a.displayName}
                        </option>
                      ))}
                    </Select>
                  </label>
                  {more && <p className="text-sm">{t('truncated')}</p>}
                  <AccountEconomics key={id} accountId={id} />
                </div>
              );
            }}
          </QueryState>
        </CardBody>
      </Card>
    </div>
  );
}

/** Breaches and warnings share their columns; the heading and a worded badge on every row tell them apart. */
function MarginTable({ kind, rows }: { kind: 'breach' | 'warning'; rows: SupplyMarginBreachDto[] }) {
  const t = useTranslations('supply-analytics.breaches');
  const models = useAdminModels();
  const tp = useTranslations('supply-analytics.prices');
  // The same words as on the procurement page: one finding, one label.
  const tm = useTranslations('supply.margin');
  return (
    <DataTable<SupplyMarginBreachDto>
      label={t(`${kind}.title`)}
      rows={rows}
      rowKey={(b) => `${b.accountId}:${b.modelId}:${b.costRateId}`}
      empty={t(`${kind}.empty`)}
      columns={[
        {
          header: t('account'),
          cell: (b) => (
            <span className="grid justify-items-start gap-1">
              <bdi>{b.accountName ?? b.accountId}</bdi>
              <Badge tone={kind === 'breach' ? 'danger' : 'warning'}>{t(`${kind}.badge`)}</Badge>
              {b.overflowRate && <Badge tone="warning">{tm('overflowRate')}</Badge>}
            </span>
          ),
        },
        { header: t('model'), cell: (b) => <bdi>{models.data?.find((m) => m.id === b.modelId)?.displayName ?? b.modelId}</bdi> },
        {
          header: t('detail'),
          cell: (b) => (
            <ul className="grid gap-1 text-xs">
              {b.prices.flatMap((p) =>
                p.dimensions.map((d) => (
                  <li key={`${p.scope}:${p.workspaceId}:${d.dimension}`}>
                    {`${t(`scopes.${p.scope}`)} · `}
                    {tp.has(d.dimension) ? tp(d.dimension) : <Ltr>{d.dimension}</Ltr>}
                    {` · ${t('cost')} `}
                    <Amount value={d.unitCost} />
                    {` · ${t(`${kind}.limit`)} `}
                    <Amount value={d.maximumUnitCost} />
                    {` · ${t('target')} `}
                    <Percent bps={p.targetMarginBps} />
                  </li>
                )),
              )}
            </ul>
          ),
        },
      ]}
    />
  );
}

export function MarginFindings() {
  const t = useTranslations('supply-analytics.breaches');
  const locale = useUiLocale();
  const query = useQuery({ queryKey: [...KEY, 'breaches'], queryFn: () => apiData(`${BASE}/margin/breaches`, supplyMarginBreachesSchema), retry: false });
  return (
    <Card>
      <CardHeader title={t('title')} />
      <CardBody>
        <QueryState query={query}>
          {({ checkedAt, breaches, warnings }) => (
            <div className="grid grid-cols-1 gap-4">
              <p className="text-xs text-fg-muted">{t('checkedAt', { time: formatDateTime(checkedAt, locale) })}</p>
              <section className="grid grid-cols-1 gap-2">
                <h3 className="font-medium">{t('breach.title')}</h3>
                <p className="text-sm text-fg-muted">{t('breach.hint')}</p>
                <MarginTable kind="breach" rows={breaches} />
              </section>
              <section className="grid grid-cols-1 gap-2">
                <h3 className="font-medium">{t('warning.title')}</h3>
                <p className="text-sm text-fg-muted">{t('warning.hint')}</p>
                {/* Optional in the contract: absent is "not reported", not "none". */}
                {warnings === undefined ? <Unknown reason={t('warning.notReported')} /> : <MarginTable kind="warning" rows={warnings} />}
              </section>
            </div>
          )}
        </QueryState>
      </CardBody>
    </Card>
  );
}

function Economics() {
  const t = useTranslations('supply-analytics.economics');
  const synthetic = useSyntheticAccounts();
  return (
    <div className="grid grid-cols-1 gap-4">
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SyntheticNotice show={synthetic.size > 0} />
      <Totals />
      <MarginFindings />
      <Capacity />
      <PerAccount />
    </div>
  );
}

export function EconomicsScreen() {
  return (
    <RequireOperator>
      <Economics />
    </RequireOperator>
  );
}
