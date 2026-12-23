'use client';

import { billingSettingsDtoSchema, updateBillingSettingsRequestSchema, type BillingSettingsDto } from '@muxai/contracts';
import { bpsToPercent, Card, CardBody, CardHeader, formatDateTime, formatInteger, formatToman, Ltr, formatPercent } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { ConfirmButton } from '@/components/confirm';
import { ActionDialog, bps, digits, integer, text, type Values } from '@/components/action-dialog';
import { PageHeader, QueryState } from '@/components/page';
import { RateLimits } from '@/components/rate-limits';
import { RequireOperator } from '@/components/require';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

const BASE = '/api/admin/billing/settings';
const SELLER = ['legalName', 'address', 'taxId'] as const;
const PAYEE = ['bankName', 'accountHolder', 'accountNumber', 'iban'] as const;
const nullable = (v: Values, name: string) => text(v, name) || null;

function Section({ title, hint, rows, edit }: { title: string; hint?: string; rows: [string, React.ReactNode][]; edit: React.ReactNode }) {
  return (
    <Card>
      <CardHeader title={title} description={hint} actions={edit} />
      <CardBody>
        <dl className="grid gap-3 sm:grid-cols-2">
          {rows.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-fg-muted">{label}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
      </CardBody>
    </Card>
  );
}

function Sections({ settings }: { settings: BillingSettingsDto }) {
  const t = useTranslations('admin.platform');
  const locale = useUiLocale();
  const submit = (body: unknown) => apiData(BASE, billingSettingsDtoSchema, { method: 'PATCH', body });
  const common = {
    triggerProps: { size: 'sm' as const, variant: 'secondary' as const },
    trigger: t('edit'),
    submitLabel: t('save'),
    success: t('saved'),
    schema: updateBillingSettingsRequestSchema,
    submit,
  };
  const value = (input: string | null, ltr = false) =>
    input === null ? <span className="text-fg-muted">{t('notConfigured')}</span> : ltr ? <Ltr className="break-all">{input}</Ltr> : <bdi>{input}</bdi>;

  const rate = settings.exchangeRate;
  return (
    <>
      {rate && (
        <>
          {(rate.stale || rate.expiresSoon) && (
            <p role="alert" data-testid="rate-warning" className={`rounded-md px-3 py-2 ${rate.stale ? 'bg-danger-soft text-danger' : 'bg-warning-soft text-warning'}`}>
              {rate.stale
                ? rate.expiresAt
                  ? t('rate.stale', { date: formatDateTime(rate.expiresAt, locale) })
                  : t('rate.neverSet')
                : t('rate.expiresSoon', { date: formatDateTime(rate.expiresAt!, locale) })}
            </p>
          )}
          <Section
            title={t('rate.title')}
            hint={t('rate.hint')}
            rows={[
              [t('tomanPerUsd'), <bdi key="r">{formatToman(settings.tomanPerUsd, locale)}</bdi>],
              [t('rate.setAt'), rate.setAt ? formatDateTime(rate.setAt, locale) : t('rate.never')],
              [t('rate.expiresAt'), rate.expiresAt ? formatDateTime(rate.expiresAt, locale) : t('rate.never')],
              [t('rate.validHours'), formatInteger(rate.validHours, locale)],
              [t('rate.noticeHours'), formatInteger(rate.noticeHours, locale)],
            ]}
            edit={
              <div className="flex flex-wrap gap-2">
                <ConfirmButton
                  testId="rate-confirm"
                  danger={false}
                  label={t('rate.confirm')}
                  title={t('rate.confirm')}
                  description={t('rate.confirmBody', { rate: formatToman(settings.tomanPerUsd, locale) })}
                  success={t('saved')}
                  action={() => submit({ confirmExchangeRate: true })}
                />
                <ActionDialog
                  {...common}
                  title={t('rate.title')}
                  initial={{ validHours: String(rate.validHours), noticeHours: String(rate.noticeHours) }}
                  fields={[
                    { name: 'validHours', label: t('rate.validHours'), type: 'number' },
                    { name: 'noticeHours', label: t('rate.noticeHours'), type: 'number' },
                  ]}
                  toBody={(v) => ({ exchangeRate: { validHours: integer(v, 'validHours'), noticeHours: integer(v, 'noticeHours') } })}
                />
              </div>
            }
          />
        </>
      )}
      <Section
        title={t('pricing')}
        hint={t('updated', { date: formatDateTime(settings.updatedAt, locale) })}
        rows={[
          [t('tomanPerUsd'), <bdi key="r">{formatToman(settings.tomanPerUsd, locale)}</bdi>],
          [t('tax'), <bdi key="t">{formatPercent(settings.taxBps, locale)}</bdi>],
          [t('margin'), <bdi key="m">{formatPercent(settings.defaultTargetMarginBps, locale)}</bdi>],
          [t('ttl'), formatInteger(settings.reservationTtlSeconds, locale)],
        ]}
        edit={
          <ActionDialog
            {...common}
            title={t('pricing')}
            description={t('pricingHint')}
            initial={{
              tomanPerUsd: settings.tomanPerUsd,
              tax: bpsToPercent(settings.taxBps),
              margin: bpsToPercent(settings.defaultTargetMarginBps),
              reservationTtlSeconds: String(settings.reservationTtlSeconds),
            }}
            fields={[
              { name: 'tomanPerUsd', label: t('tomanPerUsd'), type: 'number' },
              { name: 'tax', label: t('tax'), type: 'money' },
              { name: 'margin', label: t('margin'), type: 'money' },
              { name: 'reservationTtlSeconds', label: t('ttl'), type: 'number' },
            ]}
            toBody={(v) => ({
              tomanPerUsd: digits(v, 'tomanPerUsd'),
              taxBps: bps(v, 'tax'),
              defaultTargetMarginBps: bps(v, 'margin'),
              reservationTtlSeconds: integer(v, 'reservationTtlSeconds'),
            })}
          />
        }
      />
      <Section
        title={t('seller')}
        hint={t('sellerHint')}
        rows={SELLER.map((key) => [t(key), value(settings.seller[key], key === 'taxId')])}
        edit={
          <ActionDialog
            {...common}
            title={t('seller')}
            description={t('clearHint')}
            initial={Object.fromEntries(SELLER.map((k) => [k, settings.seller[k] ?? '']))}
            fields={SELLER.map((name) => ({ name, label: t(name) }))}
            toBody={(v) => ({ seller: Object.fromEntries(SELLER.map((k) => [k, nullable(v, k)])) })}
          />
        }
      />
      <Section
        title={t('payee')}
        hint={t('payeeHint')}
        rows={PAYEE.map((key) => [t(key), value(settings.payee[key], key === 'iban' || key === 'accountNumber')])}
        edit={
          <ActionDialog
            {...common}
            title={t('payee')}
            description={t('clearHint')}
            initial={Object.fromEntries(PAYEE.map((k) => [k, settings.payee[k] ?? '']))}
            fields={PAYEE.map((name) => ({ name, label: t(name), ltr: name === 'iban' || name === 'accountNumber' }))}
            toBody={(v) => ({ payee: Object.fromEntries(PAYEE.map((k) => [k, nullable(v, k)])) })}
          />
        }
      />
    </>
  );
}

function Settings() {
  const t = useTranslations('admin.platform');
  const settings = useQuery({ queryKey: ['admin', 'billing-settings'], queryFn: () => apiData(BASE, billingSettingsDtoSchema) });
  return (
    <div className="grid grid-cols-1 gap-4">
      <PageHeader title={t('title')} description={t('subtitle')} />
      <QueryState query={settings} rows={6}>
        {(data) => <Sections settings={data} />}
      </QueryState>
      <RateLimits admin />
    </div>
  );
}

export function AdminSettingsScreen() {
  return (
    <RequireOperator>
      <Settings />
    </RequireOperator>
  );
}
