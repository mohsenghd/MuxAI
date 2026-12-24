'use client';

// What stands between a prepaid amount and an unplanned bill, for one account: what the seller is
// confirmed to stop, how much metered overflow is authorized, and when to warn about the balance.
// Every statement is the operator's own: nothing is pre-ticked and each confirmation expires.
import {
  balanceThresholdSchema,
  confirmSellerStopSchema,
  createOverflowCapSchema,
  lowerOverflowCapSchema,
  archiveOverflowCapSchema,
  overflowCapSchema,
  sellerStopConfirmationSchema,
  setBalanceThresholdsSchema,
  supplyOverageSchema,
  updateOverflowCapSchema,
  withdrawSellerStopSchema,
  type OverflowCapDto,
  type SellerStopConfirmationDto,
  type SupplyAccountDto,
  type SupplyOverageDto,
} from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, digits, integer, isoOrNull, money, text, type FieldDef, type Values } from '@/components/action-dialog';
import { PagedTable } from '@/components/data-table';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { Absent, Note } from './connection-common.tsx';
import { BASE, Gate, seg } from './shared.tsx';

/** A confirmation within this of its end is warned about. */
export const EXPIRY_WARNING_MS = 6 * 3_600_000;
export const confirmationState = (c: Pick<SellerStopConfirmationDto, 'status' | 'validUntil'>, now: number): 'expired' | 'expiring' | 'ok' | 'ended' => {
  if (c.status === 'WITHDRAWN' || c.status === 'SUPERSEDED') return 'ended';
  const left = Date.parse(c.validUntil) - now;
  if (c.status === 'EXPIRED' || left <= 0) return 'expired';
  return left <= EXPIRY_WARNING_MS ? 'expiring' : 'ok';
};

// As many rows as the contract takes. A row appears once the one before it is filled, so clearing a
// row removes it and filling the last shown one adds the next.
const ROWS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
const rowShown = (v: Values, n: number, amount: string) => n === 1 || ROWS.some((m) => m >= n - 1 && Boolean(text(v, `currency${m}`) || text(v, `${amount}${m}`)));
const accountUrl = (id: string) => `${BASE}/accounts/${seg(id)}`;

export function ConfirmStop({ accountId, kind }: { accountId: string; kind: 'HARD_STOP_ENABLED' | 'SELLER_BALANCE' }) {
  const t = useTranslations('supply-connections.overage');
  const locale = useUiLocale();
  const balance = kind === 'SELLER_BALANCE';
  const fields: FieldDef[] = [
    { name: 'asOf', label: t('asOf'), type: 'datetime-local', hint: t('asOfHint') },
    { name: 'validForHours', label: t('validForHours'), type: 'number', hint: t('validForHint') },
    ...(balance
      ? ([
          ...ROWS.flatMap((n): FieldDef[] => [
            { name: `currency${n}`, label: t('currency', { n: formatInteger(n, locale) }), ltr: true, visible: (v) => rowShown(v, n, 'total'), ...(n > 1 ? { hint: t('optional') } : {}) },
            { name: `total${n}`, label: t('total', { n: formatInteger(n, locale) }), ltr: true, visible: (v) => rowShown(v, n, 'total'), ...(n === 1 ? { hint: t('totalHint') } : {}) },
          ]),
          { name: 'exposure', label: t('exposure'), type: 'money', hint: t('exposureHint') },
          // Three statements of the operator; each is ticked by hand.
          { name: 'noAutoRecharge', label: t('noAutoRecharge'), type: 'checkbox' },
          { name: 'noCreditLine', label: t('noCreditLine'), type: 'checkbox' },
          { name: 'noOtherUse', label: t('noOtherUse'), type: 'checkbox' },
        ] as FieldDef[])
      : []),
    { name: 'reason', label: t('reason'), type: 'textarea' },
  ];
  const toBody = (v: Values) => ({
    kind,
    asOf: isoOrNull(v, 'asOf') ?? '',
    validForHours: integer(v, 'validForHours') ?? undefined,
    reason: text(v, 'reason'),
    ...(balance
      ? {
          balances: ROWS.filter((n) => text(v, `currency${n}`) || digits(v, `total${n}`)).map((n) => ({
            currency: text(v, `currency${n}`).toUpperCase(),
            total: digits(v, `total${n}`),
          })),
          exposure: money(v, 'exposure'),
          noAutoRecharge: v.noAutoRecharge === true,
          noCreditLine: v.noCreditLine === true,
          noOtherUse: v.noOtherUse === true,
        }
      : {}),
  });
  const title = balance ? t('confirmBalance') : t('confirmStop');
  return (
    <ActionDialog
      testId={balance ? 'confirm-balance' : 'confirm-stop'}
      trigger={title}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={title}
      description={t(balance ? 'confirmBalanceBody' : 'confirmStopBody')}
      fields={fields}
      initial={{ validForHours: '24' }}
      toBody={toBody}
      schema={confirmSellerStopSchema}
      submit={(body) => apiData(`${accountUrl(accountId)}/overage/confirmations`, sellerStopConfirmationSchema, { method: 'POST', body })}
      submitLabel={t('record')}
      success={t('recorded')}
    />
  );
}

function Withdraw({ accountId, kind }: { accountId: string; kind: SellerStopConfirmationDto['kind'] }) {
  const t = useTranslations('supply-connections.overage');
  return (
    <ActionDialog
      testId="confirmation-withdraw"
      trigger={t('withdraw')}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={t('withdraw')}
      description={t('withdrawBody')}
      danger
      fields={[{ name: 'reason', label: t('reason'), type: 'textarea' }]}
      toBody={(v) => ({ kind, reason: text(v, 'reason') })}
      schema={withdrawSellerStopSchema}
      submit={(body) => apiData(`${accountUrl(accountId)}/overage/withdraw`, sellerStopConfirmationSchema, { method: 'POST', body })}
      submitLabel={t('withdraw')}
    />
  );
}

export function Confirmation({ confirmation: c, accountId, now, actions }: { confirmation: SellerStopConfirmationDto; accountId: string; now: number; actions: SupplyOverageDto['allowedActions'] }) {
  const t = useTranslations('supply-connections.overage');
  const locale = useUiLocale();
  const state = confirmationState(c, now);
  return (
    <li className="grid gap-1 rounded-md border border-border p-2 text-sm" data-testid="confirmation">
      <p className="flex flex-wrap items-center gap-2 font-medium">
        {t(`kind.${c.kind}`)}
        <Badge tone={state === 'ok' ? 'success' : state === 'ended' ? 'neutral' : 'warning'}>{t(`status.${state === 'expired' ? 'EXPIRED' : c.status}`)}</Badge>
      </p>
      <p className="font-medium">{t('expires', { time: formatDateTime(c.validUntil, locale) })}</p>
      {state === 'expiring' && <Note tone="warning">{t('expiring')}</Note>}
      {state === 'expired' && <Note tone="warning">{t('expired')}</Note>}
      {c.balances && (
        <p>
          {c.balances.map((b) => (
            <Ltr key={b.currency} className="me-2">{`${b.total} ${b.currency}`}</Ltr>
          ))}
        </p>
      )}
      {c.exposure !== null && <p>{t('exposureIs', { amount: formatUsd(c.exposure, locale) })}</p>}
      <p className="text-xs break-all text-fg-muted">
        {t.rich('by', { user: c.createdBy.name ?? c.byUserId, who: (chunks) => <bdi>{chunks}</bdi>, asOf: formatDateTime(c.asOf, locale) })} · <bdi>{c.reason}</bdi>
      </p>
      {c.status === 'IN_FORCE' && (
        <div>
          <Gate actions={actions} action={c.kind === 'HARD_STOP_ENABLED' ? 'withdraw_hard_stop' : 'withdraw_balance'} label={t('withdraw')}>
            <Withdraw accountId={accountId} kind={c.kind} />
          </Gate>
        </div>
      )}
    </li>
  );
}

const capUrl = `${BASE}/overflow-caps`;

/** A cap is refused above what the agreement leaves, so its figure stands beside the input. */
function useCeilingHint(agreementCap: string | null) {
  const t = useTranslations('supply-connections.overage');
  const locale = useUiLocale();
  return agreementCap === null ? {} : { hint: t('ceilingInput', { amount: formatUsd(agreementCap, locale) }) };
}

function CreateCap({ account: a, agreementCap }: { account: SupplyAccountDto; agreementCap: string | null }) {
  const t = useTranslations('supply-connections.overage');
  const ceiling = useCeilingHint(agreementCap);
  return (
    <ActionDialog
      testId="cap-create"
      trigger={t('setCap')}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={t('setCap')}
      description={t('setCapBody')}
      fields={[
        ...(a.quotaGroupId
          ? ([{ name: 'scope', label: t('capScope'), type: 'select', options: ['ACCOUNT', 'QUOTA_GROUP'].map((s) => ({ value: s, label: t(`scope.${s}`) })) }] as FieldDef[])
          : []),
        { name: 'cap', label: t('cap'), type: 'money', ...ceiling },
        { name: 'validFrom', label: t('validFrom'), type: 'datetime-local', hint: t('validFromHint') },
        { name: 'validTo', label: t('validTo'), type: 'datetime-local' },
        { name: 'reason', label: t('reason'), type: 'textarea' },
      ]}
      initial={{ scope: 'ACCOUNT' }}
      toBody={(v) => {
        const group = text(v, 'scope') === 'QUOTA_GROUP';
        const from = isoOrNull(v, 'validFrom');
        return {
          scope: group ? 'QUOTA_GROUP' : 'ACCOUNT',
          scopeId: group ? a.quotaGroupId : a.id,
          cap: money(v, 'cap'),
          ...(from ? { validFrom: from } : {}),
          validTo: isoOrNull(v, 'validTo') ?? '',
          reason: text(v, 'reason'),
        };
      }}
      schema={createOverflowCapSchema}
      submit={(body) => apiData(capUrl, overflowCapSchema, { method: 'POST', body })}
      submitLabel={t('record')}
      success={t('recorded')}
    />
  );
}

/** Raising or extending asks for the second factor; lowering is a separate, open action. */
export function Cap({ cap: c, agreementCap = null }: { cap: OverflowCapDto; agreementCap?: string | null }) {
  const ceiling = useCeilingHint(agreementCap);
  const t = useTranslations('supply-connections.overage');
  const locale = useUiLocale();
  const usd = (value: string) => formatUsd(value, locale);
  const url = `${capUrl}/${seg(c.id)}`;
  return (
    <li className="grid gap-1 rounded-md border border-border p-2 text-sm" data-testid="overflow-cap">
      <p className="flex flex-wrap items-center gap-2 font-medium">
        {t(`scope.${c.scope}`)}
        {c.archivedAt && <Badge tone="neutral">{t('archived')}</Badge>}
      </p>
      <p>{c.cap === null ? t('notAuthorized') : t(c.scope === 'AGREEMENT' ? 'ceiling' : 'capIs', { amount: usd(c.cap) })}</p>
      <p className="font-medium">{t('room', { amount: usd(c.room) })}</p>
      <p className="text-fg-muted">{t('counters', { held: usd(c.held), spent: usd(c.spent), open: usd(c.open) })}</p>
      <p className="text-xs text-fg-muted">
        {t('period', { from: formatDateTime(c.validFrom, locale), to: c.validTo ? formatDateTime(c.validTo, locale) : '—' })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Gate actions={c.allowedActions} action="update" label={t('raise')}>
          <ActionDialog
            testId="cap-raise"
            trigger={t('raise')}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={t('raise')}
            description={t('raiseBody')}
            fields={[
              { name: 'cap', label: t('cap'), type: 'money', ...ceiling },
              { name: 'validTo', label: t('validTo'), type: 'datetime-local' },
              { name: 'reason', label: t('reason'), type: 'textarea' },
            ]}
            toBody={(v) => ({
              ...(digits(v, 'cap') ? { cap: money(v, 'cap') } : {}),
              ...(isoOrNull(v, 'validTo') ? { validTo: isoOrNull(v, 'validTo')! } : {}),
              reason: text(v, 'reason'),
            })}
            schema={updateOverflowCapSchema}
            submit={(body) => apiData(url, overflowCapSchema, { method: 'PATCH', body })}
            submitLabel={t('record')}
          />
        </Gate>
        <Gate actions={c.allowedActions} action="lower" label={t('lower')}>
          <ActionDialog
            testId="cap-lower"
            trigger={t('lower')}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={t('lower')}
            description={t('lowerBody')}
            fields={[
              { name: 'cap', label: t('cap'), type: 'money' },
              { name: 'reason', label: t('reason'), type: 'textarea' },
            ]}
            toBody={(v) => ({ cap: money(v, 'cap'), reason: text(v, 'reason') })}
            schema={lowerOverflowCapSchema}
            submit={(body) => apiData(`${url}/lower`, overflowCapSchema, { method: 'POST', body })}
            submitLabel={t('lower')}
          />
        </Gate>
        <Gate actions={c.allowedActions} action="archive" label={t('archive')}>
          <ActionDialog
            testId="cap-archive"
            trigger={t('archive')}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={t('archive')}
            description={t('archiveBody')}
            danger
            fields={[{ name: 'reason', label: t('reason'), type: 'textarea' }]}
            toBody={(v) => ({ reason: text(v, 'reason') })}
            schema={archiveOverflowCapSchema}
            submit={(body) => apiData(`${url}/archive`, overflowCapSchema, { method: 'POST', body })}
            submitLabel={t('archive')}
          />
        </Gate>
      </div>
    </li>
  );
}

export function Thresholds({ accountId, thresholds }: { accountId: string; thresholds: SupplyOverageDto['balanceThresholds'] }) {
  const t = useTranslations('supply-connections.overage');
  const locale = useUiLocale();
  return (
    <div className="grid gap-1 text-sm">
      <h4 className="font-medium">{t('thresholds')}</h4>
      <Note>{t('thresholdsHint')}</Note>
      {thresholds.length === 0 ? (
        <Note>{t('noThresholds')}</Note>
      ) : (
        <ul>
          {thresholds.map((line) => (
            <li key={line.currency} className="flex flex-wrap items-center gap-2">
              <Ltr>{`${line.threshold} ${line.currency}`}</Ltr>
              {line.alertedAt && <Badge tone="warning">{t('below', { time: formatDateTime(line.alertedAt, locale) })}</Badge>}
            </li>
          ))}
        </ul>
      )}
      <div>
        <ActionDialog
          testId="balance-thresholds"
          trigger={t('editThresholds')}
          triggerProps={{ size: 'sm', variant: 'secondary' }}
          title={t('editThresholds')}
          description={t('thresholdsReplace')}
          fields={ROWS.flatMap((n): FieldDef[] => [
            { name: `currency${n}`, label: t('currency', { n: formatInteger(n, locale) }), ltr: true, visible: (v) => rowShown(v, n, 'threshold') },
            { name: `threshold${n}`, label: t('threshold', { n: formatInteger(n, locale) }), ltr: true, visible: (v) => rowShown(v, n, 'threshold') },
          ])}
          // Every stored line is in the form: saving replaces the set, so a line left out would be deleted.
          initial={Object.fromEntries(thresholds.flatMap((line, i) => [[`currency${i + 1}`, line.currency], [`threshold${i + 1}`, line.threshold]]))}
          toBody={(v) => ({
            thresholds: ROWS
              .filter((n) => text(v, `currency${n}`) || digits(v, `threshold${n}`))
              .map((n) => ({ currency: text(v, `currency${n}`).toUpperCase(), threshold: digits(v, `threshold${n}`) })),
          })}
          schema={setBalanceThresholdsSchema}
          submit={(body) => apiData(`${accountUrl(accountId)}/balance-thresholds`, z.array(balanceThresholdSchema), { method: 'PUT', body })}
          submitLabel={t('record')}
          success={t('recorded')}
        />
      </div>
    </div>
  );
}

export function OverageBody({ data: d, account: a, now }: { data: SupplyOverageDto; account: SupplyAccountDto; now: number }) {
  const t = useTranslations('supply-connections.overage');
  const tg = useTranslations('supply-connections.gap');
  const locale = useUiLocale();
  return (
    <div className="grid gap-3">
      {!d.underGate ? (
        <Note>{t('notGated')}</Note>
      ) : d.gaps.length === 0 ? (
        <p className="text-sm font-medium text-success">{t('assured')}</p>
      ) : (
        <div className="grid gap-1 text-sm" data-testid="overage-gaps">
          <p className="font-medium text-warning">{t('notAssured')}</p>
          <ul className="list-disc ps-5">
            {d.gaps.map((gap) => (
              <li key={gap}>
                {tg(gap)} <span className="text-fg-muted">{tg(`${gap}_fix`)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">{t('confirmations')}</h4>
        {d.confirmations.length === 0 ? (
          <Note>{t('noConfirmations')}</Note>
        ) : (
          <ul className="grid gap-2">
            {d.confirmations.map((c) => (
              <Confirmation key={c.id} confirmation={c} accountId={a.id} now={now} actions={d.allowedActions} />
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2">
          <Gate actions={d.allowedActions} action="confirm_hard_stop" label={t('confirmStop')}>
            <ConfirmStop accountId={a.id} kind="HARD_STOP_ENABLED" />
          </Gate>
          <Gate actions={d.allowedActions} action="confirm_balance" label={t('confirmBalance')}>
            <ConfirmStop accountId={a.id} kind="SELLER_BALANCE" />
          </Gate>
        </div>
        <details className="text-sm">
          <summary className="cursor-pointer">{t('history')}</summary>
          <PagedTable<SellerStopConfirmationDto>
            label={t('history')}
            queryKey={['admin', 'supply', 'confirmations', a.id]}
            fetchPage={(cursor) => apiPage(`${accountUrl(a.id)}/overage/confirmations`, sellerStopConfirmationSchema, { cursor })}
            rowKey={(c) => c.id}
            empty={t('noConfirmations')}
            columns={[
              { header: t('what'), cell: (c) => <>{t(`kind.${c.kind}`)} · {t(`status.${c.status}`)}</> },
              { header: t('who'), cell: (c) => (c.createdBy.name !== null ? <bdi>{c.createdBy.name}</bdi> : <Ltr className="text-xs break-all">{c.byUserId}</Ltr>) },
              { header: t('asOf'), cell: (c) => <Time value={c.asOf} /> },
              { header: t('until'), cell: (c) => <Time value={c.validUntil} /> },
            ]}
          />
        </details>
      </div>
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">{t('caps')}</h4>
        {/* The agreement's own figure is the ceiling of everything below it. */}
        {d.agreementCap === null ? (
          <Note>{t('noCaps')}</Note>
        ) : (
          <>
            <p className="text-sm font-medium" data-testid="ceiling">
              {t('ceiling', { amount: formatUsd(d.agreementCap, locale) })}
            </p>
            <Note>{t('ceilingHint')}</Note>
          </>
        )}
        {d.caps.length > 0 && (
          <ul className="grid gap-2">
            {d.caps.map((c) => (
              <Cap key={c.id} cap={c} agreementCap={d.agreementCap} />
            ))}
          </ul>
        )}
        <Gate actions={d.allowedActions} action="set_cap" label={t('setCap')}>
          <div>
            <CreateCap account={a} agreementCap={d.agreementCap} />
          </div>
        </Gate>
      </div>
      <Thresholds accountId={a.id} thresholds={d.balanceThresholds} />
    </div>
  );
}

function Time({ value }: { value: string }) {
  return <>{formatDateTime(value, useUiLocale())}</>;
}

export function OverageControl({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply-connections.overage');
  const query = useQuery({
    queryKey: ['admin', 'supply', 'overage', a.id],
    queryFn: () => apiData(`${accountUrl(a.id)}/overage`, supplyOverageSchema),
    retry: false,
  });
  return (
    <section className="grid gap-2" aria-label={t('title')}>
      <h3 className="font-medium">{t('title')}</h3>
      {query.error ? (
        <Absent error={query.error} retry={() => void query.refetch()} />
      ) : !query.data ? (
        <Note>{t('reading')}</Note>
      ) : (
        <OverageBody data={query.data} account={a} now={query.dataUpdatedAt} />
      )}
    </section>
  );
}
