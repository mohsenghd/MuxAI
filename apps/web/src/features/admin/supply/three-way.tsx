'use client';

// One account and period seen from three sides computed without each other: the ledger's journal,
// what customers were charged, and what the seller says was used. Differences are listed one by one
// and never netted; INCOMPLETE is not a success.
import { supplyThreeWayQuerySchema, supplyThreeWaySchema, type SupplyAccountDto, type SupplyThreeWayDto } from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger, formatUsd, Input, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { Absent, Note } from './connection-common.tsx';
import { BASE, Facts, seg, useValueLabel } from './shared.tsx';

const TONE = { AGREED: 'success', INCOMPLETE: 'warning', DIFFERENCES: 'danger' } as const;
const DAY = /^\d{4}-\d\d-\d\d$/;
const instant = (day: string) => (DAY.test(day) ? `${day}T00:00:00.000Z` : undefined);

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 rounded-md border border-border p-2" aria-label={title}>
      <h3 className="font-medium">{title}</h3>
      {children}
    </section>
  );
}

export function ThreeWayResult({ data: d }: { data: SupplyThreeWayDto }) {
  const t = useTranslations('supply-connections.threeWay');
  const label = useValueLabel();
  const locale = useUiLocale();
  const usd = (value: string) => <Ltr>{formatUsd(value, locale)}</Ltr>;
  const units = (value: string) => formatInteger(value, locale);
  const shown = (listed: number, total: number) =>
    total > listed ? <Note>{t('listed', { listed: formatInteger(listed, locale), total: formatInteger(total, locale) })}</Note> : null;
  const { revenue: r, cost: c } = d;
  return (
    <div className="grid gap-3">
      <p className="flex flex-wrap items-center gap-2" data-testid="three-way-state">
        <Badge tone={TONE[d.state]}>{t(`state.${d.state}`)}</Badge>
        <span className="text-xs text-fg-muted">
          {t('period', { from: formatDateTime(d.from, locale), to: formatDateTime(d.to, locale) })}
        </span>
      </p>
      {d.missing.length > 0 && (
        <ul className="list-disc ps-5 text-sm text-warning">
          {d.missing.map((code) => (
            <li key={code}>{t(`missing.${code}`)}</li>
          ))}
        </ul>
      )}
      <Block title={t('revenue')}>
        <Facts
          rows={[
            [t('journal'), usd(r.journal)],
            [t('charges'), usd(r.charges)],
            [t('difference'), usd(r.difference)],
            [t('paid'), usd(r.paid)],
            [t('requests'), formatInteger(r.requests, locale)],
          ]}
        />
        {r.differing.length > 0 && (
          <ul className="grid gap-1 text-sm text-danger" data-testid="revenue-differences">
            {r.differing.map((x) => (
              <li key={x.requestId}>
                <Ltr className="break-all">{x.requestId}</Ltr> · {t('journal')} {usd(x.journal)} · {t('charges')} {usd(x.charged)}
              </li>
            ))}
          </ul>
        )}
        {shown(r.differing.length, r.differingCount)}
      </Block>
      <Block title={t('cost')}>
        <Facts
          rows={[
            [t('recognizedFixed'), usd(c.recognizedFixed)],
            [t('invoicedUsage'), usd(c.invoicedUsage)],
            [t('bookedUsage'), usd(c.bookedUsage)],
            [t('pendingRequests'), formatInteger(c.pendingRequests, locale)],
            [t('overflowBooked'), usd(c.overflow.booked)],
            [t('overflowEngine'), usd(c.overflow.engine)],
            [t('overflowDifference'), usd(c.overflow.difference)],
            [t('openRequests'), formatInteger(c.overflow.openRequests, locale)],
            [t('openExposure'), usd(c.overflow.openExposure)],
          ]}
        />
        {c.overflow.differing.length > 0 && (
          <ul className="grid gap-1 text-sm text-danger" data-testid="overflow-differences">
            {c.overflow.differing.map((x) => (
              <li key={x.requestId}>
                <Ltr className="break-all">{x.requestId}</Ltr> · {t('overflowBooked')} {usd(x.booked)} · {t('overflowEngine')} {usd(x.engine)}
              </li>
            ))}
          </ul>
        )}
        {shown(c.overflow.differing.length, c.overflow.differingCount)}
      </Block>
      <Block title={t('usage')}>
        {d.usage.length === 0 && <Note tone="warning">{t('noWindows')}</Note>}
        {d.usage.map((u) => (
          <div key={`${u.definitionId}-${u.from}`} className="grid gap-1 text-sm">
            <p className="font-medium">
              <bdi>{u.label ?? label(u.unit)}</bdi> · {label(u.unit)} · {t(`evidence.${u.evidence}`)}
            </p>
            <p className="text-xs text-fg-muted">{t('period', { from: formatDateTime(u.from, locale), to: formatDateTime(u.to, locale) })}</p>
            <p>
              {t('counted')} {units(u.counted)} · {t('reported')} {u.reported === null ? t('noEvidence') : units(u.reported)}
              {u.difference !== null && (
                <span className={u.difference === '0' ? undefined : 'text-danger'}>
                  {' '}
                  · {t('difference')} <Ltr>{u.difference}</Ltr>
                </span>
              )}
            </p>
            {u.unknownUsageAttempts > 0 && <p className="text-warning">{t('unknownAttempts', { count: formatInteger(u.unknownUsageAttempts, locale) })}</p>}
          </div>
        ))}
      </Block>
      <Block title={t('balance')}>
        {d.balance.length === 0 && <Note>{t('noBalance')}</Note>}
        {d.balance.map((b) => {
          // Money at the seller, in its own currency and as it sent it.
          const own = (value: string) => <Ltr>{`${value} ${b.currency}`}</Ltr>;
          return (
            <div key={b.currency} className="grid gap-1 text-sm">
              <p className="text-xs text-fg-muted">{t('period', { from: formatDateTime(b.from, locale), to: formatDateTime(b.to, locale) })}</p>
              <Facts
                rows={[
                  [t('opening'), own(b.opening)],
                  [t('closing'), own(b.closing)],
                  [t('decrease'), own(b.decrease)],
                  [t('increase'), own(b.increase)],
                  [t('balanceBooked'), usd(b.booked)],
                  [t('comparison'), t(`balanceStatus.${b.status}`)],
                  ...(b.difference === null ? [] : ([[t('difference'), usd(b.difference)]] satisfies [string, ReactNode][])),
                ]}
              />
            </div>
          );
        })}
      </Block>
    </div>
  );
}

export function ThreeWay({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply-connections.threeWay');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const range = { from: instant(from), to: instant(to) };
  const valid = supplyThreeWayQuerySchema.safeParse(range).success;
  const query = useQuery({
    queryKey: ['admin', 'supply', 'three-way', a.id, range.from, range.to],
    queryFn: () => {
      const search = new URLSearchParams(Object.entries(range).flatMap(([k, v]) => (v ? [[k, v]] : []))).toString();
      return apiData(`${BASE}/accounts/${seg(a.id)}/reconciliation${search ? `?${search}` : ''}`, supplyThreeWaySchema);
    },
    enabled: valid,
    retry: false,
  });
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-sm">
          {t('from')}
          <Input type="date" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          {t('to')}
          <Input type="date" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <Note>{t('periodHint')}</Note>
      {!valid ? (
        <p role="alert" className="text-sm text-danger">
          {t('badPeriod')}
        </p>
      ) : query.error ? (
        <Absent error={query.error} retry={() => void query.refetch()} />
      ) : !query.data ? (
        <Note>{t('reading')}</Note>
      ) : (
        <ThreeWayResult data={query.data} />
      )}
    </div>
  );
}
