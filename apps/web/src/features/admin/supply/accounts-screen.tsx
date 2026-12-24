'use client';

import { CheckStatus } from './check-status.tsx';
import {
  accountQuotaSchema,
  SUPPLY_ACCOUNT_STATES,
  supplyAccountSchema,
  type SupplyAccountDto,
} from '@muxai/contracts';
import { Button, Card, CardBody, Checkbox, formatDate, formatInteger, formatList, formatUsd, Input, LoadMore, Ltr, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { Fragment, useEffect, useState } from 'react';
import { DataTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { ApiError, apiData, apiPage } from '@/lib/api/client';
import { usePagedList } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';
import { AccountDetailDrawer } from './account-drawer.tsx';
import { AccountDialog } from './account-forms.tsx';
import { BulkActions } from './bulk.tsx';
import { ExportButton, ImportButton } from './import-export.tsx';
import { QuotaBar } from './quota-bar.tsx';
import { tightestByBucket, type WindowBucket } from './quota.ts';
import { BASE, seg, SupplyStatus, SyntheticBadge, useAdminModels, useSuppliers, useValueLabel } from './shared.tsx';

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

/** Landed cost of the term that covers today, with every correction so far. */
function CostCell({ account }: { account: SupplyAccountDto }) {
  const locale = useUiLocale();
  const cost = account.currentTerm?.currentLandedCost;
  return cost ? <Ltr>{formatUsd(cost, locale)}</Ltr> : <>—</>;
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
  // A refusal elsewhere links to one subscription with `?account=`.
  const linked = useSearchParams()?.get('account') ?? null;
  useEffect(() => {
    if (linked) setOpen(linked);
  }, [linked]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const tb = useTranslations('supply.bulk');
  const common = useTranslations('common');
  const filters = {
    search: search.trim() || undefined,
    supplierId: supplierId || undefined,
    state: state || undefined,
    routingEnabled: routing || undefined,
  };
  const paged = usePagedList(['admin', 'supply', 'accounts', filters], (cursor) =>
    apiPage(`${BASE}/accounts`, supplyAccountSchema, { cursor, ...filters }),
  );
  // Only rows that are on screen can be acted on.
  const selected = (paged.rows ?? []).filter((a) => picked.has(a.id));
  const allPicked = !!paged.rows?.length && selected.length === paged.rows.length;
  const toggle = (id: string, on: boolean) =>
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <>
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ImportButton />
            <ExportButton query={filters} />
            <AccountDialog />
          </div>
        }
      />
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
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={allPicked} onChange={(e) => setPicked(new Set(e.target.checked ? paged.rows?.map((a) => a.id) : []))} />
            {tb('selectAll')}
          </label>
          <BulkActions selected={selected} />
        </div>
        <QueryState query={{ data: paged.rows, error: paged.error, refetch: paged.refetch }}>
          {(rows) => (
            <>
        <DataTable<SupplyAccountDto>
          label={t('title')}
          testId="supply-accounts"
          rows={rows}
          empty={t('empty')}
          emptyBody={t('emptyBody')}
          rowKey={(a) => a.id}
          columns={[
            {
              header: t('id'),
              cell: (a) => (
                <span className="flex items-start gap-2">
                  <Checkbox className="mt-1" aria-label={tb('select', { name: a.displayName })} checked={picked.has(a.id)} onChange={(e) => toggle(a.id, e.target.checked)} />
                  <span className="grid">
                    <bdi className="font-medium">{a.displayName}</bdi>
                    <Ltr className="text-xs break-all text-fg-muted">{a.id}</Ltr>
                    <span>
                      <SyntheticBadge providerId={a.providerId} />
                    </span>
                  </span>
                </span>
              ),
            },
            // Nine columns did not fit and the last ones scrolled away, so related facts share one.
            {
              header: t('supplierPlan'),
              cell: (a) => (
                <span className="grid max-w-56 min-w-36 gap-0.5">
                  <span dir="auto">{a.supplierName}</span>
                  {a.planName && <span dir="auto" className="text-xs text-fg-muted">{a.planName}</span>}
                  <span className="text-xs text-fg-muted">
                    {t('models')}:{' '}
                    {a.supportedModelIds === null ? (
                      t('allModels')
                    ) : (
                      <span dir="auto">{formatList(a.supportedModelIds.map((id) => models.data?.find((m) => m.id === id)?.displayName ?? id), locale)}</span>
                    )}
                  </span>
                  <span className="text-xs text-fg-muted">
                    {t('cost')}: <CostCell account={a} />
                  </span>
                </span>
              ),
            },
            {
              header: t('usage'),
              cell: (a) => (
                <span className="grid grid-cols-[max-content_minmax(0,1fr)] items-start gap-x-3 gap-y-2 lg:w-56">
                  {(['short', 'weekly', 'monthly'] as const).map((bucket) => (
                    <Fragment key={bucket}>
                      <span className="text-xs whitespace-nowrap text-fg-muted">{t(`window.${bucket}`)}</span>
                      <QuotaCell account={a} bucket={bucket} />
                    </Fragment>
                  ))}
                </span>
              ),
            },
            {
              header: t('statusHealth'),
              cell: (a) => (
                <span className="grid justify-items-start gap-1">
                  <SupplyStatus value={a.state} />
                  <span className="text-xs text-fg-muted">{a.routingEnabled ? t('routingOn') : t('routingOff')}</span>
                  <span className="text-xs text-fg-muted">
                    {a.attestation && a.lastCheck?.status !== 'VERIFIED' ? <CheckStatus check={a.lastCheck} attestation={a.attestation} /> : a.lastVerificationOk === null || a.lastCheck?.status === 'VERIFICATION_PENDING' ? t('notChecked') : a.lastVerificationOk ? t('checkOk') : t('checkFailed')}
                  </span>
                  <span className="text-xs text-fg-muted">
                    {t('expiration')}: {a.currentTerm ? formatDate(a.currentTerm.endsAt, locale) : t('noTerm')}
                  </span>
                  <span className="text-xs text-fg-muted">
                    {t('inFlight')}: <InFlightCell account={a} />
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
              <LoadMore hasMore={paged.hasNextPage} loading={paged.isFetchingNextPage} onClick={() => void paged.fetchNextPage()} label={common('loadMore')} />
            </>
          )}
        </QueryState>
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
