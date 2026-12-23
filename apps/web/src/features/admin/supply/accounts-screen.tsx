'use client';

import {
  accountQuotaSchema,
  SUPPLY_ACCOUNT_STATES,
  supplyAccountSchema,
  supplyTermSchema,
  type SupplyAccountDto,
} from '@muxai/contracts';
import { Button, Card, CardBody, formatDate, formatInteger, formatUsd, Input, Ltr, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { PagedTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { ApiError, apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { AccountDetailDrawer } from './account-drawer.tsx';
import { AccountDialog } from './account-forms.tsx';
import { QuotaBar } from './quota-bar.tsx';
import { tightestByBucket, type WindowBucket } from './quota.ts';
import { BASE, seg, SupplyStatus, useAdminModels, useSuppliers, useValueLabel } from './shared.tsx';

function useQuota(id: string) {
  return useQuery({
    queryKey: ['admin', 'supply', 'quota', id],
    queryFn: () => apiData(`${BASE}/accounts/${seg(id)}/quota`, accountQuotaSchema),
    retry: false,
  });
}

/** 404 means the capacity endpoint is not there; anything else is a failure to read it. */
function QuotaMissing({ error }: { error: unknown }) {
  const t = useTranslations('supply.quota');
  const notYet = error instanceof ApiError && error.status === 404;
  return <span className="text-xs text-fg-muted">{notYet ? t('notAvailable') : t('unreadable')}</span>;
}

export function QuotaCell({ account, bucket }: { account: SupplyAccountDto; bucket: WindowBucket }) {
  const t = useTranslations('supply.quota');
  const query = useQuota(account.id);
  if (query.error) return <QuotaMissing error={query.error} />;
  if (!query.data) return <span className="text-xs text-fg-muted">…</span>;
  const window = tightestByBucket(query.data.windows)[bucket];
  return window ? <QuotaBar window={window} compact /> : <span className="text-xs text-fg-muted">{t('noWindow')}</span>;
}

function InFlightCell({ account }: { account: SupplyAccountDto }) {
  const locale = useUiLocale();
  const query = useQuota(account.id);
  if (query.error) return <QuotaMissing error={query.error} />;
  return <>{query.data ? formatInteger(query.data.inFlight, locale) : '…'}</>;
}

/** Landed cost of the term that covers today. */
function CostCell({ account }: { account: SupplyAccountDto }) {
  const locale = useUiLocale();
  const query = useQuery({
    queryKey: ['admin', 'supply', 'terms', account.id],
    queryFn: () => apiData(`${BASE}/accounts/${seg(account.id)}/terms`, z.array(supplyTermSchema)),
    enabled: account.currentTerm !== null,
  });
  const term = query.data?.find((x) => x.id === account.currentTerm?.id);
  return term ? <Ltr>{formatUsd(term.currentLandedCost ?? term.landedCost, locale)}</Ltr> : <>—</>;
}

function Accounts() {
  const t = useTranslations('supply.accounts');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const suppliers = useSuppliers();
  const models = useAdminModels();
  const [search, setSearch] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [state, setState] = useState('');
  const [routing, setRouting] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const filters = {
    search: search.trim() || undefined,
    supplierId: supplierId || undefined,
    state: state || undefined,
    routingEnabled: routing || undefined,
  };
  return (
    <>
      <PageHeader title={t('title')} description={t('subtitle')} actions={<AccountDialog />} />
      <Card>
        <CardBody className="grid gap-2 border-b border-border sm:grid-cols-4">
          <Input type="search" aria-label={t('search')} placeholder={t('search')} value={search} onChange={(e) => setSearch(e.target.value)} />
          <Select aria-label={t('supplier')} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">{t('allSuppliers')}</option>
            {suppliers.data?.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </Select>
          <Select aria-label={t('status')} value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">{t('allStates')}</option>
            {SUPPLY_ACCOUNT_STATES.map((s) => (
              <option key={s} value={s}>{label(s)}</option>
            ))}
          </Select>
          <Select aria-label={t('routingFilter')} value={routing} onChange={(e) => setRouting(e.target.value)}>
            <option value="">{t('anyRouting')}</option>
            <option value="true">{tc('enabled')}</option>
            <option value="false">{tc('disabled')}</option>
          </Select>
        </CardBody>
        <PagedTable<SupplyAccountDto>
          label={t('title')}
          testId="supply-accounts"
          queryKey={['admin', 'supply', 'accounts', filters]}
          fetchPage={(cursor) => apiPage(`${BASE}/accounts`, supplyAccountSchema, { cursor, ...filters })}
          empty={t('empty')}
          emptyBody={t('emptyBody')}
          rowKey={(a) => a.id}
          columns={[
            {
              header: t('id'),
              cell: (a) => (
                <span className="grid">
                  <bdi className="font-medium">{a.displayName}</bdi>
                  <Ltr className="text-xs break-all text-fg-muted">{a.id}</Ltr>
                </span>
              ),
            },
            {
              header: t('supplierPlan'),
              cell: (a) => (
                <span className="grid">
                  <bdi>{a.supplierName}</bdi>
                  {a.planName && <bdi className="text-xs text-fg-muted">{a.planName}</bdi>}
                </span>
              ),
            },
            {
              header: t('models'),
              cell: (a) =>
                a.supportedModelIds === null ? (
                  t('allModels')
                ) : (
                  <bdi>{a.supportedModelIds.map((id) => models.data?.find((m) => m.id === id)?.displayName ?? id).join(', ')}</bdi>
                ),
            },
            { header: t('cost'), cell: (a) => <CostCell account={a} /> },
            { header: t('shortUsage'), cell: (a) => <QuotaCell account={a} bucket="short" /> },
            { header: t('weeklyUsage'), cell: (a) => <QuotaCell account={a} bucket="weekly" /> },
            { header: t('monthlyUsage'), cell: (a) => <QuotaCell account={a} bucket="monthly" /> },
            { header: t('inFlight'), cell: (a) => <InFlightCell account={a} /> },
            { header: t('expiration'), cell: (a) => (a.currentTerm ? formatDate(a.currentTerm.endsAt, locale) : t('noTerm')) },
            {
              header: t('statusHealth'),
              cell: (a) => (
                <span className="grid justify-items-start gap-1">
                  <SupplyStatus value={a.state} />
                  <span className="text-xs text-fg-muted">{a.routingEnabled ? t('routingOn') : t('routingOff')}</span>
                  <span className="text-xs text-fg-muted">
                    {a.lastVerificationOk === null ? t('notChecked') : a.lastVerificationOk ? t('checkOk') : t('checkFailed')}
                  </span>
                </span>
              ),
            },
          ]}
          actions={(a) => (
            <Button size="sm" variant="secondary" data-testid="account-open" onClick={() => setOpen(a.id)}>
              {tc('open')}
            </Button>
          )}
        />
      </Card>
      <AccountDetailDrawer accountId={open} onClose={() => setOpen(null)} />
    </>
  );
}

export function AccountsScreen() {
  return (
    <RequireOperator>
      <Accounts />
    </RequireOperator>
  );
}
