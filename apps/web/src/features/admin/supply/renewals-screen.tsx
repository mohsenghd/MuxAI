'use client';

import {
  setInventorySettingsSchema,
  supplyRenewalSchema,
  supplyRenewalSummarySchema,
  supplyTermSchema,
  type SupplyInventorySettingsDto,
  type SupplyRenewalDto,
  type SupplyTermDto,
} from '@muxai/contracts';
import { Badge, Card, CardBody, CardHeader, formatDateTime, formatInteger, formatList, formatUsd, Ltr, normalizeDigits, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { ActionDialog } from '@/components/action-dialog';
import { PagedTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Stats } from '@/components/stat';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { TermDialog } from './account-forms.tsx';
import { BASE, list, SupplyStatus, useAccountOptions, useSuppliers } from './shared.tsx';

const settingsSchema = z.object({ warningDays: z.array(z.number().int()), updatedAt: z.string().nullable() });
const WINDOWS = [7, 14, 30, 90, 365];

function Settings() {
  const t = useTranslations('supply.renewals');
  const tc = useTranslations('supply.common');
  const locale = useUiLocale();
  const query = useQuery({
    queryKey: ['admin', 'supply', 'renewal-settings'],
    queryFn: (): Promise<SupplyInventorySettingsDto> => apiData(`${BASE}/renewals/settings`, settingsSchema),
  });
  return (
    <Card>
      <CardHeader title={t('warnings')} description={t('warningsHint')} />
      <CardBody>
        <QueryState query={query}>
          {(s) => (
            <div className="flex flex-wrap items-center gap-3">
              <span>
                {s.warningDays.length ? t('daysBefore', { days: formatList(s.warningDays.map((d) => formatInteger(d, locale)), locale) }) : t('noWarnings')}
              </span>
              <span className="text-xs text-fg-muted">{s.updatedAt ? formatDateTime(s.updatedAt, locale) : t('defaults')}</span>
              <ActionDialog
                testId="warning-settings"
                trigger={tc('edit')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={t('warnings')}
                fields={[{ name: 'warningDays', label: t('warningDays'), hint: t('warningDaysHint'), ltr: true }]}
                initial={{ warningDays: s.warningDays.join(', ') }}
                toBody={(v) => ({ warningDays: list(v, 'warningDays').map((d) => Number(normalizeDigits(d))) })}
                schema={setInventorySettingsSchema}
                submit={(body) => apiData(`${BASE}/renewals/settings`, settingsSchema, { method: 'PUT', body })}
                submitLabel={tc('save')}
                success={tc('saved')}
              />
            </div>
          )}
        </QueryState>
      </CardBody>
    </Card>
  );
}

function Renewals() {
  const t = useTranslations('supply.renewals');
  const tt = useTranslations('supply.terms');
  const locale = useUiLocale();
  const suppliers = useSuppliers();
  const accounts = useAccountOptions();
  const [days, setDays] = useState(30);
  const [supplierId, setSupplierId] = useState('');
  const filters = { days, supplierId: supplierId || undefined };
  const summary = useQuery({
    queryKey: ['admin', 'supply', 'renewal-summary', filters],
    queryFn: () => {
      const params = new URLSearchParams({ days: String(days), ...(supplierId ? { supplierId } : {}) });
      return apiData(`${BASE}/renewals/summary?${params}`, supplyRenewalSummarySchema);
    },
  });
  const n = (value: number) => formatInteger(value, locale);
  return (
    <div className="grid grid-cols-1 gap-4">
      <PageHeader title={t('title')} description={t('subtitle')} />
      <p className="rounded-md border border-border bg-surface-muted px-3 py-2 text-sm">{t('nothingAutomatic')}</p>
      <div className="flex flex-wrap gap-2">
        <Select className="w-auto" aria-label={t('window')} value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {WINDOWS.map((d) => (
            <option key={d} value={d}>
              {t('withinDays', { days: n(d) })}
            </option>
          ))}
        </Select>
        <Select className="w-auto" aria-label={t('supplier')} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
          <option value="">{t('allSuppliers')}</option>
          {suppliers.data?.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      </div>
      <QueryState query={summary}>
        {(s) => (
          <Stats
            items={[
              [t('count'), n(s.count)],
              [t('ended'), n(s.ended)],
              [t('budget'), <Ltr key="b">{formatUsd(s.budgetUsd, locale)}</Ltr>],
              [t('unknownBudgets'), n(s.unknownBudgets)],
            ]}
          />
        )}
      </QueryState>
      <Card>
        <CardHeader title={t('upcoming')} />
        <PagedTable<SupplyRenewalDto>
          label={t('upcoming')}
          queryKey={['admin', 'supply', 'renewals', filters]}
          fetchPage={(cursor) => apiPage(`${BASE}/renewals/upcoming`, supplyRenewalSchema, { cursor, ...filters })}
          empty={t('empty')}
          rowKey={(r) => r.termId}
          columns={[
            {
              header: t('account'),
              cell: (r) => (
                <span className="grid justify-items-start gap-1">
                  <bdi>{r.accountName}</bdi>
                  <SupplyStatus value={r.accountState} />
                </span>
              ),
            },
            {
              header: t('supplier'),
              cell: (r) => (
                <span className="grid">
                  <bdi>{r.supplierName}</bdi>
                  {r.planName && <bdi className="text-xs text-fg-muted">{r.planName}</bdi>}
                </span>
              ),
            },
            { header: t('endsAt'), cell: (r) => formatDateTime(r.endsAt, locale) },
            {
              header: t('daysLeft'),
              cell: (r) => (r.daysLeft === 0 ? <Badge tone="danger">{t('endedBadge')}</Badge> : n(r.daysLeft)),
            },
            { header: t('autoRenewal'), cell: (r) => (r.autoRenewal ? t('autoOn') : t('autoOff')) },
            {
              header: t('estimate'),
              cell: (r) => (
                <span className="grid">
                  {r.budget.usd === null ? <span>{t('unknown')}</span> : <Ltr>≈ {formatUsd(r.budget.usd, locale)}</Ltr>}
                  <span className="text-xs text-fg-muted">{t(`basis.${r.budget.basis}`)}</span>
                  {r.listPrice && <Ltr className="text-xs text-fg-muted">{`${r.listPrice.amount} ${r.listPrice.currency}`}</Ltr>}
                </span>
              ),
            },
          ]}
          actions={(r) => <TermDialog accountId={r.accountId} renewal />}
        />
      </Card>
      <Card>
        <CardHeader title={t('history')} />
        <PagedTable<SupplyTermDto>
          label={t('history')}
          queryKey={['admin', 'supply', 'renewal-history']}
          fetchPage={(cursor) => apiPage(`${BASE}/renewals/history`, supplyTermSchema, { cursor })}
          empty={tt('empty')}
          rowKey={(r) => r.id}
          columns={[
            { header: t('account'), cell: (r) => <bdi>{accounts.data?.find((a) => a.id === r.accountId)?.displayName ?? r.accountId}</bdi> },
            { header: tt('period'), cell: (r) => `${formatDateTime(r.startsAt, locale)} – ${formatDateTime(r.endsAt, locale)}` },
            { header: tt('price'), cell: (r) => <Ltr>{`${r.price} ${r.currency}`}</Ltr> },
            { header: tt('landed'), cell: (r) => <Ltr>{formatUsd(r.currentLandedCost ?? r.landedCost, locale)}</Ltr> },
            { header: tt('purchasedAt'), cell: (r) => formatDateTime(r.purchasedAt, locale) },
          ]}
        />
      </Card>
      <Settings />
    </div>
  );
}

export function RenewalsScreen() {
  return (
    <RequireOperator>
      <Renewals />
    </RequireOperator>
  );
}
