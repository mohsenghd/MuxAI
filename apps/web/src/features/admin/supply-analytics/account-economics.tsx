'use client';

import { priceListDtoSchema, supplyCostRateSchema, type SupplyAccountEconomicsDto, type SupplyCostRateDto } from '@muxai/contracts';
import { formatCalendarDate, formatDateTime, formatInteger } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { z } from 'zod';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, useAdminModels, useValueLabel } from '../supply/shared.tsx';
import { KEY, useAccountEconomics } from './data.ts';
import { Amount, CapacityDifferences, EstimateBox, NotYetRecognized, Percent, ProfitBasis, SourceMark, Stat, Stats, Unknown } from './marks.tsx';

type Prices = z.infer<typeof priceListDtoSchema>;
const PRICE_KEYS = ['input', 'cachedInput', 'cacheWrite', 'output', 'perImage', 'perAudioSecond'] as const;

function PriceList({ prices }: { prices: Prices }) {
  const t = useTranslations('supply-analytics.prices');
  return (
    <ul className="text-xs">
      {PRICE_KEYS.map((key) => {
        const value = prices[key];
        return value === undefined ? null : (
          <li key={key}>
            {t(key)}: <Amount value={value} />
          </li>
        );
      })}
    </ul>
  );
}

function PlanningRates({ accountId }: { accountId: string }) {
  const t = useTranslations('supply-analytics.economics');
  const locale = useUiLocale();
  const models = useAdminModels();
  const query = useQuery({
    queryKey: [...KEY, 'rates', accountId],
    queryFn: async () => (await apiPage(`${BASE}/cost-rates`, supplyCostRateSchema, { accountId, current: 'true', limit: 100 })).data,
    retry: false,
  });
  return (
    <QueryState query={query}>
      {(rows) => (
        <DataTable<SupplyCostRateDto>
          label={t('rates')}
          rows={rows}
          rowKey={(r) => r.id}
          empty={t('noRates')}
          columns={[
            {
              header: t('model'),
              cell: (r) => <bdi>{r.modelId === null ? t('otherModels') : (models.data?.find((m) => m.id === r.modelId)?.displayName ?? r.modelId)}</bdi>,
            },
            { header: t('planningRate'), cell: (r) => <PriceList prices={r.unitCosts} /> },
            { header: t('rateBasis'), cell: (r) => (r.overridden ? t('stated') : t('computed')) },
            { header: t('validFrom'), cell: (r) => formatDateTime(r.validFrom, locale) },
          ]}
        />
      )}
    </QueryState>
  );
}

export function AccountFigures({ data }: { data: SupplyAccountEconomicsDto }) {
  const t = useTranslations('supply-analytics.economics');
  const label = useValueLabel();
  const locale = useUiLocale();
  const a = data.actual;
  const pending = a.pendingCostRecords;
  // `null` cost: no term is recorded for the account. `termId` does not say that, it only echoes the query.
  const unrecorded = a.landedCost === null;
  const cost = (value: string | null) => <Amount value={value} reason={t('whyNoCost')} />;
  const marginReason = pending > 0 ? t('whyPending') : t('whyNoRevenue');
  const u = data.utilization;
  const f = data.forecast;
  const quantity = (value: string | null) => (value === null ? <Unknown /> : <bdi className="tabular-nums">{formatInteger(value, locale)}</bdi>);
  const governing = data.capacity?.governing;
  return (
    <div className="grid grid-cols-1 gap-4">
      <p className="text-xs text-fg-muted">{t('asOf', { time: formatDateTime(data.asOf, locale) })}</p>
      {unrecorded && <p className="text-sm font-medium">{t('nothingRecorded')}</p>}
      <h3 className="font-medium">{t('actual')}</h3>
      <Stats>
        <Stat label={t('purchaseCost')}>{cost(a.purchaseCost)}</Stat>
        <Stat label={t('landedCost')}>{cost(a.landedCost)}</Stat>
        <Stat label={t('recognized')}>
          <Amount value={a.recognizedExpense} />
          <NotYetRecognized recognized={a.recognizedExpense} paid={a.landedCost} />
        </Stat>
        <Stat label={t('incremental')}><Amount value={a.incrementalExpense} /></Stat>
        <Stat label={t('revenue')}><Amount value={a.attributedNetRevenue} /></Stat>
        <Stat label={t('grossProfit')}>
          <Amount value={a.grossProfit} />
          <ProfitBasis basis={a.grossProfitBasis} pending={pending} />
        </Stat>
        <Stat label={t('grossMargin')}><Percent bps={a.grossMarginBps} reason={marginReason} /></Stat>
        <Stat label={t('returnOnCost')}><Percent bps={a.returnOnCostBps} reason={pending > 0 ? t('whyPending') : t('whyNoCost')} /></Stat>
        <Stat label={t('costPerMillion')}><Amount value={a.costPerMillionTokens} reason={unrecorded ? t('whyNoCost') : t('whyNoTokens')} /></Stat>
        <Stat label={t('revenuePerMillion')}><Amount value={a.revenuePerMillionTokens} reason={t('whyNoTokens')} /></Stat>
        <Stat label={t('tokens')}>
          {quantity(a.consumedTokens)}
          <span className="block font-normal">
            <SourceMark source={a.usageSource} confidence={a.confidence} />
          </span>
        </Stat>
        <Stat label={t('pending')}>{formatInteger(pending, locale)}</Stat>
        <Stat label={t('unknownUsage')}>{formatInteger(a.unknownUsageAttempts, locale)}</Stat>
        <Stat label={t('promo')}><Amount value={a.promoUsage} /></Stat>
        <Stat label={t('subscriptionValue')}><Amount value={a.subscriptionUsageValue} /></Stat>
      </Stats>
      <CapacityDifferences comparison={data.capacityComparison} />

      <h3 className="font-medium">{t('targets')}</h3>
      <Stats>
        <Stat label={t('breakEven')}>{cost(data.targets.breakEvenRevenue)}</Stat>
        <Stat label={t('targetMargin')}><Percent bps={data.targets.targetMarginBps} /></Stat>
        <Stat label={t('targetRevenue')}>
          <Amount value={data.targets.targetRevenue} reason={unrecorded ? t('whyNoCost') : t('whyRefundsExceed')} />
        </Stat>
      </Stats>

      <h3 className="font-medium">{t('utilization')}</h3>
      {u ? (
        <div className="grid justify-items-start gap-2">
          <SourceMark source={u.usageSource} confidence={u.confidence} />
          <Stats>
            <Stat label={`${t('allowance')} (${label(u.unit)})`}>{quantity(u.allowance)}</Stat>
            <Stat label={t('consumed')}>{quantity(u.consumed)}</Stat>
            <Stat label={t('remaining')}>{quantity(u.remaining)}</Stat>
            <Stat label={t('utilized')}><Percent bps={u.utilizationBps} /></Stat>
          </Stats>
        </div>
      ) : (
        <Unknown reason={t('whyNoUtilization')} />
      )}
      {governing && (
        <div className="grid justify-items-start gap-1 text-sm">
          <span className="font-medium">{t('governing', { unit: label(governing.unit) })}</span>
          <span>
            {t('governingAmounts', {
              consumed: formatInteger(governing.consumed, locale),
              reserved: formatInteger(governing.reserved, locale),
              remaining: formatInteger(governing.remaining, locale),
              allowance: formatInteger(governing.allowance, locale),
            })}
          </span>
          <SourceMark source={governing.usageSource} confidence={governing.confidence} />
        </div>
      )}

      {f ? (
        <EstimateBox title={t('forecast')} badge={t('forecastBadge')}>
          <p className="text-xs text-fg-muted">{t('forecastBasis', { from: formatDateTime(f.observedFrom, locale), end: formatCalendarDate(f.termEndsAt, locale) })}</p>
          <Stats>
            <Stat label={t('daysRemaining')}>{formatInteger(f.daysRemaining, locale)}</Stat>
            <Stat label={t('dailyTokens')}>{quantity(f.averageDailyTokens)}</Stat>
            <Stat label={t('unusedUnits')}>{quantity(f.estimatedUnusedUnits)}</Stat>
            <Stat label={t('unusedShare')}><Percent bps={f.estimatedUnusedBps} /></Stat>
            <Stat label={t('projectedRevenue')}><Amount value={f.projectedRevenue} /></Stat>
            <Stat label={t('projectedProfit')}>
              <Amount value={f.projectedGrossProfit} />
              <ProfitBasis basis={f.grossProfitBasis} />
            </Stat>
            <Stat label={t('projectedMargin')}><Percent bps={f.projectedGrossMarginBps} /></Stat>
          </Stats>
        </EstimateBox>
      ) : (
        <p className="text-sm">
          <span className="font-medium">{t('forecast')}: </span>
          {data.forecastUnavailable ? t(`noForecast.${data.forecastUnavailable}`) : t('noForecast.OTHER')}
        </p>
      )}

      <EstimateBox title={t('planningTitle')} badge={t('planningBadge')}>
        <p className="text-xs text-fg-muted">{t('planningHint')}</p>
        <Stats>
          <Stat label={t('allocated')}><Amount value={data.planning.allocatedCost} /></Stat>
          <Stat label={t('recognized')}><Amount value={a.recognizedExpense} /></Stat>
          <Stat label={t('unallocated')}>{formatInteger(data.planning.unallocatedAttempts, locale)}</Stat>
        </Stats>
        <PlanningRates accountId={data.accountId} />
      </EstimateBox>
    </div>
  );
}

export function AccountEconomics({ accountId }: { accountId: string }) {
  const query = useAccountEconomics(accountId);
  return <QueryState query={query}>{(data) => <AccountFigures data={data} />}</QueryState>;
}
