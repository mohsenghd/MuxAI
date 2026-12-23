'use client';

import {
  createAgreementSchema,
  createSupplyPlanSchema,
  supplierAgreementSchema,
  supplierSchema,
  SUPPLY_BILLING_CYCLES,
  supplyPlanSchema,
  updateSupplyPlanSchema,
  type SupplierAgreementDto,
  type SupplyPlanDto,
} from '@muxai/contracts';
import { buttonVariants, Card, CardBody, CardHeader, formatDate, formatInteger, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { ActionDialog, integer, text, type FieldDef, type Values } from '@/components/action-dialog';
import { PagedTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, decimal, Facts, list, orNull, seg, SupplyStatus } from './shared.tsx';
import { SupplierDialog } from './suppliers-screen.tsx';

function NewAgreement({ supplierId }: { supplierId: string }) {
  const t = useTranslations('supply.agreements');
  const tc = useTranslations('supply.common');
  return (
    <ActionDialog
      testId="agreement-create"
      trigger={t('create')}
      triggerProps={{ size: 'sm' }}
      title={t('create')}
      description={t('createHint')}
      fields={[{ name: 'name', label: t('name') }]}
      toBody={(v) => ({ supplierId, name: text(v, 'name') })}
      schema={createAgreementSchema}
      submit={(body) => apiData(`${BASE}/agreements`, supplierAgreementSchema, { method: 'POST', body })}
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

function PlanDialog({ supplierId, currency, plan }: { supplierId: string; currency: string; plan?: SupplyPlanDto }) {
  const t = useTranslations('supply.plans');
  const tc = useTranslations('supply.common');
  const fields: FieldDef[] = [
    { name: 'name', label: t('name') },
    { name: 'billingCycle', label: t('cycle'), type: 'select', options: SUPPLY_BILLING_CYCLES.map((c) => ({ value: c, label: t(`cycles.${c}`) })) },
    { name: 'cycleDays', label: t('cycleDays'), type: 'number', visible: (v) => v.billingCycle === 'CUSTOM' },
    { name: 'currency', label: t('currency'), ltr: true },
    { name: 'listPrice', label: t('listPrice'), type: 'money' },
    { name: 'supportedModels', label: t('models'), hint: tc('commaList'), ltr: true },
    { name: 'modalities', label: t('modalities'), hint: tc('commaList'), ltr: true },
    { name: 'notes', label: tc('notes'), type: 'textarea' },
    ...(plan ? [{ name: 'archived', label: t('archived'), type: 'checkbox' } as FieldDef] : []),
  ];
  const toBody = (v: Values) => ({
    ...(plan ? { archived: v.archived === true } : { supplierId }),
    name: text(v, 'name'),
    billingCycle: text(v, 'billingCycle'),
    cycleDays: text(v, 'billingCycle') === 'CUSTOM' ? integer(v, 'cycleDays') : null,
    currency: text(v, 'currency').toUpperCase(),
    listPrice: decimal(v, 'listPrice') || null,
    supportedModels: list(v, 'supportedModels'),
    modalities: list(v, 'modalities'),
    notes: orNull(v, 'notes'),
  });
  return (
    <ActionDialog
      testId="plan-form"
      trigger={plan ? tc('edit') : t('create')}
      triggerProps={{ size: 'sm', variant: plan ? 'secondary' : 'primary' }}
      title={plan ? t('editTitle') : t('create')}
      fields={fields}
      initial={
        plan
          ? {
              name: plan.name,
              billingCycle: plan.billingCycle,
              cycleDays: plan.cycleDays?.toString() ?? '',
              currency: plan.currency,
              listPrice: plan.listPrice ?? '',
              supportedModels: plan.supportedModels.join(', '),
              modalities: plan.modalities.join(', '),
              notes: plan.notes ?? '',
              archived: plan.archivedAt !== null,
            }
          : { billingCycle: 'MONTHLY', currency }
      }
      toBody={toBody}
      schema={plan ? updateSupplyPlanSchema : createSupplyPlanSchema}
      submit={(body) =>
        apiData(plan ? `${BASE}/plans/${seg(plan.id)}` : `${BASE}/plans`, supplyPlanSchema, { method: plan ? 'PATCH' : 'POST', body })
      }
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

function Supplier({ id }: { id: string }) {
  const t = useTranslations('supply.suppliers');
  const ta = useTranslations('supply.agreements');
  const tp = useTranslations('supply.plans');
  const tc = useTranslations('supply.common');
  const locale = useUiLocale();
  const query = useQuery({ queryKey: ['admin', 'supply', 'supplier', id], queryFn: () => apiData(`${BASE}/suppliers/${seg(id)}`, supplierSchema) });
  return (
    <QueryState query={query}>
      {(s) => (
        <div className="grid grid-cols-1 gap-4">
          <PageHeader title={s.name} actions={<SupplierDialog supplier={s} />} />
          <Card>
            <CardBody>
              <Facts
                rows={[
                  [t('currency'), <Ltr key="c">{s.billingCurrency}</Ltr>],
                  [t('reference'), s.internalReference && <Ltr>{s.internalReference}</Ltr>],
                  [t('website'), s.website && <Ltr className="break-all">{s.website}</Ltr>],
                  [t('category'), s.category],
                  [t('integration'), s.integrationType],
                  [t('models'), s.supportedModels.length ? <Ltr>{s.supportedModels.join(', ')}</Ltr> : null],
                  [t('contact'), s.contactReference],
                  [tc('notes'), s.notes],
                ]}
              />
            </CardBody>
          </Card>
          <Card>
            <CardHeader title={ta('title')} description={ta('subtitle')} actions={<NewAgreement supplierId={s.id} />} />
            <PagedTable<SupplierAgreementDto>
              label={ta('title')}
              queryKey={['admin', 'supply', 'agreements', s.id]}
              fetchPage={(cursor) => apiPage(`${BASE}/agreements`, supplierAgreementSchema, { cursor, supplierId: s.id })}
              empty={ta('empty')}
              emptyBody={ta('createHint')}
              rowKey={(a) => a.id}
              columns={[
                { header: ta('name'), cell: (a) => <bdi>{a.name}</bdi> },
                { header: ta('status'), cell: (a) => <SupplyStatus value={a.status} /> },
                { header: ta('validTo'), cell: (a) => (a.validTo ? formatDate(a.validTo, locale) : '—') },
                { header: t('accountCount'), cell: (a) => formatInteger(a.accountCount, locale) },
              ]}
              actions={(a) => (
                <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href={`/admin/supply/agreements/${a.id}`}>
                  {tc('open')}
                </Link>
              )}
            />
          </Card>
          <Card>
            <CardHeader title={tp('title')} actions={<PlanDialog supplierId={s.id} currency={s.billingCurrency} />} />
            <PagedTable<SupplyPlanDto>
              label={tp('title')}
              queryKey={['admin', 'supply', 'plans', s.id]}
              fetchPage={(cursor) => apiPage(`${BASE}/plans`, supplyPlanSchema, { cursor, supplierId: s.id, includeArchived: 'true' })}
              empty={tp('empty')}
              rowKey={(p) => p.id}
              columns={[
                { header: tp('name'), cell: (p) => <bdi>{p.name}</bdi> },
                { header: tp('cycle'), cell: (p) => tp(`cycles.${p.billingCycle}`) },
                { header: tp('listPrice'), cell: (p) => (p.listPrice ? <Ltr>{`${p.listPrice} ${p.currency}`}</Ltr> : '—') },
                { header: t('accountCount'), cell: (p) => formatInteger(p.accountCount, locale) },
                { header: tp('archived'), cell: (p) => (p.archivedAt ? formatDate(p.archivedAt, locale) : '—') },
              ]}
              actions={(p) => <PlanDialog supplierId={s.id} currency={s.billingCurrency} plan={p} />}
            />
          </Card>
        </div>
      )}
    </QueryState>
  );
}

export function SupplierScreen({ id }: { id: string }) {
  return (
    <RequireOperator>
      <Supplier id={id} />
    </RequireOperator>
  );
}
