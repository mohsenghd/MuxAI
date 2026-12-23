'use client';

import {
  createSupplierSchema,
  supplierSchema,
  updateSupplierSchema,
  type SupplierDto,
} from '@muxai/contracts';
import { buttonVariants, Card, formatInteger, Input, Ltr } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ActionDialog, text, type FieldDef, type Values } from '@/components/action-dialog';
import { PagedTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, list, orNull, seg } from './shared.tsx';

export function SupplierDialog({ supplier }: { supplier?: SupplierDto }) {
  const t = useTranslations('supply.suppliers');
  const tc = useTranslations('supply.common');
  const fields: FieldDef[] = [
    { name: 'name', label: t('name') },
    { name: 'billingCurrency', label: t('currency'), hint: t('currencyHint'), ltr: true },
    { name: 'internalReference', label: t('reference'), ltr: true },
    { name: 'website', label: t('website'), ltr: true },
    { name: 'category', label: t('category') },
    { name: 'integrationType', label: t('integration') },
    { name: 'supportedModels', label: t('models'), hint: tc('commaList'), ltr: true },
    { name: 'contactReference', label: t('contact') },
    { name: 'notes', label: tc('notes'), type: 'textarea' },
  ];
  const toBody = (v: Values) => ({
    name: text(v, 'name'),
    billingCurrency: text(v, 'billingCurrency').toUpperCase(),
    internalReference: orNull(v, 'internalReference'),
    website: orNull(v, 'website'),
    category: orNull(v, 'category'),
    integrationType: orNull(v, 'integrationType'),
    supportedModels: list(v, 'supportedModels'),
    contactReference: orNull(v, 'contactReference'),
    notes: orNull(v, 'notes'),
  });
  return (
    <ActionDialog
      testId={supplier ? 'supplier-edit' : 'supplier-create'}
      trigger={supplier ? tc('edit') : t('create')}
      triggerProps={supplier ? { variant: 'secondary', size: 'sm' } : undefined}
      title={supplier ? t('editTitle') : t('create')}
      fields={fields}
      initial={
        supplier
          ? {
              name: supplier.name,
              billingCurrency: supplier.billingCurrency,
              internalReference: supplier.internalReference ?? '',
              website: supplier.website ?? '',
              category: supplier.category ?? '',
              integrationType: supplier.integrationType ?? '',
              supportedModels: supplier.supportedModels.join(', '),
              contactReference: supplier.contactReference ?? '',
              notes: supplier.notes ?? '',
            }
          : { billingCurrency: 'USD' }
      }
      toBody={toBody}
      schema={supplier ? updateSupplierSchema : createSupplierSchema}
      submit={(body) =>
        apiData(supplier ? `${BASE}/suppliers/${seg(supplier.id)}` : `${BASE}/suppliers`, supplierSchema, {
          method: supplier ? 'PATCH' : 'POST',
          body,
        })
      }
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

export function SuppliersScreen() {
  const t = useTranslations('supply.suppliers');
  const tc = useTranslations('supply.common');
  const locale = useUiLocale();
  const [search, setSearch] = useState('');
  return (
    <RequireOperator>
      <PageHeader title={t('title')} description={t('subtitle')} actions={<SupplierDialog />} />
      <Card>
        <div className="border-b border-border p-3">
          <Input className="max-w-xs" type="search" aria-label={t('search')} placeholder={t('search')} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <PagedTable<SupplierDto>
          label={t('title')}
          queryKey={['admin', 'supply', 'suppliers', search]}
          fetchPage={(cursor) => apiPage(`${BASE}/suppliers`, supplierSchema, { cursor, search: search.trim() || undefined })}
          empty={t('empty')}
          emptyBody={t('emptyBody')}
          rowKey={(s) => s.id}
          columns={[
            { header: t('name'), cell: (s) => <bdi>{s.name}</bdi> },
            { header: t('currency'), cell: (s) => <Ltr>{s.billingCurrency}</Ltr> },
            { header: t('category'), cell: (s) => s.category ?? '—' },
            { header: t('agreementCount'), cell: (s) => formatInteger(s.agreementCount, locale) },
            { header: t('accountCount'), cell: (s) => formatInteger(s.accountCount, locale) },
          ]}
          actions={(s) => (
            <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href={`/admin/supply/suppliers/${s.id}`}>
              {tc('open')}
            </Link>
          )}
        />
      </Card>
    </RequireOperator>
  );
}
