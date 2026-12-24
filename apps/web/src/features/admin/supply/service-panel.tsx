'use client';

// Whether one account can serve now, and if not, why and what to do. Every figure says where it comes
// from and when it was read; what the server does not report is said to be missing.
import {
  accountQuotaSchema,
  capacityReservationSchema,
  supplyAccountServiceSchema,
  supplyCostExposureSchema,
  type QuotaWindowDto,
  type SupplyAccountDto,
  type SupplyAccountServiceDto,
} from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { AccountActions } from './account-actions.tsx';
import { OverageControl } from './overage.tsx';
import { CheckStatus } from './check-status.tsx';
import { Absent, Note } from './connection-common.tsx';
import { QuotaBar } from './quota-bar.tsx';
import { BASE, Facts, seg, useValueLabel } from './shared.tsx';

type Reason = SupplyAccountServiceDto['reasons'][number];

/** The page of the record a reason points at. */
export function targetHref(target: Reason['target'], accountId: string): string {
  const id = target.id === null ? '' : seg(target.id);
  switch (target.type) {
    case 'AGREEMENT':
      return id ? `/admin/supply/agreements/${id}` : '/admin/supply/suppliers';
    case 'CONNECTION':
      return id ? `/admin/supply/connections/${id}` : '/admin/supply/connections';
    case 'POOL':
      return id ? `/admin/supply/pools/${id}` : '/admin/supply/pools';
    case 'HOLD':
      return '/admin/supply/incidents';
    case 'RATE':
      return `/admin/supply/economics?account=${seg(accountId)}`;
    default:
      return `/admin/supply/subscriptions?account=${seg(accountId)}`;
  }
}

export type Freshness = 'live' | 'estimated' | 'manual';
/** Live = the seller reported it; manual = an operator confirmed it; anything else is MuxAI's count. */
export const freshnessOf = (w: Pick<QuotaWindowDto, 'usageSource' | 'confidence' | 'stale'>): Freshness =>
  w.usageSource === 'MANUALLY_CONFIRMED' ? 'manual' : w.usageSource === 'SUPPLIER_REPORTED' && !w.stale ? 'live' : 'estimated';

/** `from` is given for a quota window: whose figure the last synchronization was. */
function Source({ kind, at, from }: { kind: Freshness; at: string | null; from?: QuotaWindowDto['lastSyncSource'] }) {
  const t = useTranslations('supply-connections.service');
  const locale = useUiLocale();
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
      <Badge tone={kind === 'live' ? 'success' : kind === 'manual' ? 'neutral' : 'warning'}>{t(kind)}</Badge>
      {from === undefined ? (
        at ? t('readAt', { time: formatDateTime(at, locale) }) : t('noReading')
      ) : (
        <span data-testid="last-sync">
          {at ? t('syncedAt', { time: formatDateTime(at, locale) }) : t('neverSynced')}
          {at && from ? ` · ${t(`syncSource.${from}`)}` : ''}
        </span>
      )}
    </span>
  );
}

/** A reset with the zone it is written in, so it cannot be read as the seller's clock. */
const withZone = (iso: string, locale: string) =>
  // The fields are spelled out: `timeZoneName` cannot be combined with `dateStyle` or `timeStyle`.
  new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-GB', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2" aria-label={title}>
      <h3 className="font-medium">{title}</h3>
      {children}
    </section>
  );
}

function Eligibility({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply-connections.service');
  const tr = useTranslations('supply-connections.reason');
  const tm = useTranslations('supply-connections.remedy');
  const tg = useTranslations('supply-connections.gap');
  const locale = useUiLocale();
  const service = useQuery({
    queryKey: ['admin', 'supply', 'service', a.id],
    queryFn: () => apiData(`${BASE}/accounts/${seg(a.id)}/service`, supplyAccountServiceSchema),
    retry: false,
  });
  if (service.error) return <Absent error={service.error} retry={() => void service.refetch()} />;
  const s = service.data;
  if (!s) return <Note>{t('reading')}</Note>;
  const params = (r: Reason) =>
    Object.fromEntries(Object.entries(r.params ?? {}).map(([k, v]) => [k, typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? formatDateTime(v, locale) : v]));
  return (
    <Section title={t('whether')}>
      <p className="flex flex-wrap items-center gap-2" data-testid="eligibility">
        <Badge tone={s.eligible ? 'success' : 'warning'}>{s.eligible ? t('eligible') : t('notEligible')}</Badge>
        {s.draining && <Badge tone="warning">{t('draining')}</Badge>}
        <span className="text-sm text-fg-muted">
          {s.inFlight === null ? t('inFlightUnknown') : t('inFlight', { count: formatInteger(s.inFlight, locale) })}
        </span>
      </p>
      {s.eligible && <Note>{t('perRequest')}</Note>}
      <ul className="grid gap-2">
        {s.reasons.map((r) => {
          const gaps = typeof r.params?.gaps === 'string' ? r.params.gaps.split(',') : [];
          return (
            <li key={r.code} className="rounded-md border border-border p-2 text-sm">
              <p className="font-medium">{tr(r.code)}</p>
              {gaps.map((gap) => (
                <p key={gap} className="text-fg-muted">
                  {tg.has(gap) ? `${tg(gap)} ${tg(`${gap}_fix`)}` : gap}
                </p>
              ))}
              {r.code === 'QUOTA_USED_UP' && params(r).resetsAt !== undefined && <p>{t('resetsAt', { time: String(params(r).resetsAt) })}</p>}
              <p className="text-fg-muted">{tm(r.remediation)}</p>
              <Link className="underline" href={targetHref(r.target, a.id)}>
                {t(`target.${r.target.type}`)}
              </Link>
            </li>
          );
        })}
      </ul>
      {s.warnings.map((w) => (
        <Note key={w} tone="warning">
          {tg(w)}
        </Note>
      ))}
    </Section>
  );
}

function Usage({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply-connections.service');
  const locale = useUiLocale();
  const quota = useQuery({ queryKey: ['admin', 'supply', 'quota', a.id], queryFn: () => apiData(`${BASE}/accounts/${seg(a.id)}/quota`, accountQuotaSchema), retry: false });
  const held = useQuery({
    queryKey: ['admin', 'supply', 'reservations', 'account', a.id],
    queryFn: () => apiPage(`${BASE}/capacity/reservations`, capacityReservationSchema, { accountId: a.id, state: 'HELD', limit: 100 }),
    retry: false,
  });
  return (
    <>
      <Section title={t('usage')}>
        {quota.error ? (
          <Absent error={quota.error} retry={() => void quota.refetch()} />
        ) : !quota.data ? (
          <Note>{t('reading')}</Note>
        ) : quota.data.windows.length === 0 ? (
          <Note tone="warning">{t('noQuota')}</Note>
        ) : (
          quota.data.windows.map((w) => (
            <div key={`${w.definitionId}-${w.windowStart}`} className="grid gap-1 rounded-md border border-border p-2">
              <QuotaBar window={w} />
              <Source kind={freshnessOf(w)} at={w.lastSyncAt} from={w.lastSyncSource} />
              <p className="text-xs text-fg-muted" data-testid="next-reset">{w.renews === false ? t('doesNotRenew') : w.nextResetAt ? t('nextReset', { time: withZone(w.nextResetAt, locale) }) : t('noReset')}</p>
            </div>
          ))
        )}
      </Section>
      <Section title={t('reservations')}>
        {held.error ? (
          <Absent error={held.error} retry={() => void held.refetch()} />
        ) : !held.data ? (
          <Note>{t('reading')}</Note>
        ) : held.data.data.length === 0 ? (
          <Note>{t('noReservations')}</Note>
        ) : (
          <p className="text-sm">
            {t(held.data.nextCursor ? 'reservationCountMore' : 'reservationCount', { count: formatInteger(held.data.data.length, locale) })}
          </p>
        )}
      </Section>
    </>
  );
}

/** Money at the seller, in its own currency and as it sent it. Not a quota: no bar, no conversion. */
function Balance({ balance }: { balance: SupplyAccountDto['balance'] }) {
  const t = useTranslations('supply-connections.service');
  return (
    <div className="grid gap-1">
      <h4 className="text-sm font-medium">{t('balance')}</h4>
      {balance === null ? (
        <Note>{t('noBalance')}</Note>
      ) : (
        <>
          <ul data-testid="balance">
            {balance.balances.map((line) => (
              <li key={line.currency}>
                <Ltr className="font-medium">{`${line.total} ${line.currency}`}</Ltr>
              </li>
            ))}
          </ul>
          <Source kind="live" at={balance.reportedAt} />
          <Note>{t('balanceNote')}</Note>
        </>
      )}
    </div>
  );
}

function Exposure({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply-connections.exposure');
  const label = useValueLabel();
  const locale = useUiLocale();
  const query = useQuery({ queryKey: ['admin', 'supply', 'exposure', a.id], queryFn: () => apiData(`${BASE}/accounts/${seg(a.id)}/exposure`, supplyCostExposureSchema), retry: false });
  const usd = (value: string | null) => (value === null ? t('notKnown') : <Ltr>{formatUsd(value, locale)}</Ltr>);
  const e = query.data;
  return (
    <Section title={t('title')}>
      {query.error ? (
        <Absent error={query.error} retry={() => void query.refetch()} />
      ) : !e ? (
        <Note>{t('reading')}</Note>
      ) : (
        <>
          <Note>{t('neverAdd')}</Note>
          {e.overflow.status === 'AUTHORIZED' && <Note>{t('capRefusal')}</Note>}
          {e.prepaid ? (
            <Facts
              rows={[
                [
                  t('remaining'),
                  <span key="r" className="flex flex-wrap items-center gap-2" data-testid="remaining">
                    {e.prepaid.remaining !== null && e.prepaid.unit ? `${formatInteger(e.prepaid.remaining, locale)} ${label(e.prepaid.unit)}` : t('notKnown')}
                    {e.prepaid.remainingSource && <Badge tone="neutral">{t(`remainingSource.${e.prepaid.remainingSource}`)}</Badge>}
                  </span>,
                ],
                [t('termEnds'), formatDateTime(e.prepaid.termEndsAt, locale)],
                [t('planningValue'), usd(e.prepaid.planningValue)],
                [t('unrecognized'), usd(e.prepaid.unrecognizedCost)],
              ]}
            />
          ) : (
            <Note tone="warning">{t('noTerm')}</Note>
          )}
          <Facts
            rows={[
              [t('overflow'), t(`overflowStatus.${e.overflow.status}`)],
              [t('cap'), usd(e.overflow.cap)],
              [t('unused'), usd(e.overflow.unused)],
              [t('spent'), usd(e.overflow.spent)],
              [t('held'), usd(e.overflow.held)],
              [t('open'), usd(e.overflow.open)],
              [t('booked'), usd(e.overflow.booked)],
              [t('openRequests'), formatInteger(e.overflow.openRequests, locale)],
              [t('openExposure'), usd(e.overflow.openExposure)],
            ]}
          />
        </>
      )}
      {/* The account's own copy of the newest report stands in while the figures cannot be read. */}
      <Balance balance={e ? e.balance : a.balance} />
    </Section>
  );
}

export function ServicePanel({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply-connections.service');
  const ta = useTranslations('supply-connections.access');
  const locale = useUiLocale();
  return (
    <div className="grid gap-4">
      {a.accessMethod === 'PORTAL_LOGIN_ONLY' && <Note tone="warning">{ta('pendingNote')}</Note>}
      <Eligibility account={a} />
      <Facts
        rows={[
          [t('expiry'), a.currentTerm ? formatDateTime(a.currentTerm.endsAt, locale) : t('noTerm')],
          [t('lastSync'), a.lastSyncAt ? formatDateTime(a.lastSyncAt, locale) : t('never')],
          [t('health'), <CheckStatus key="c" check={a.lastCheck} attestation={a.attestation} />],
          [
            t('lastError'),
            a.lastError ? (
              <span key="e">
                <Ltr>{a.lastError.code}</Ltr> · {t(`errorSource.${a.lastError.source}`)} · {formatDateTime(a.lastError.at, locale)}
                {a.lastError.detail && <Ltr className="block text-xs break-all text-fg-muted">{a.lastError.detail}</Ltr>}
              </span>
            ) : (
              t('noError')
            ),
          ],
        ]}
      />
      <Usage account={a} />
      <OverageControl account={a} />
      <Exposure account={a} />
      <Section title={t('stopResume')}>
        <Note>{t('stopResumeHint')}</Note>
        <AccountActions account={a} />
      </Section>
    </div>
  );
}
