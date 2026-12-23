'use client';

import {
  adminPaymentDtoSchema,
  adminTransactionDtoSchema,
  paymentStatusSchema,
  refundRequestSchema,
  rejectPaymentRequestSchema,
  type AdminPaymentDto,
  type PaymentStatus,
} from '@muxai/contracts';
import { Badge, buttonVariants, Card, formatDateTime, formatToman, formatUsd, Ltr, Select } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ActionDialog, money, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { ProofLink } from '../billing/invoice-screen.tsx';
import { PaymentStatusBadge } from '../billing/status.tsx';

const base = '/api/admin/payments';

function Actions({ row }: { row: AdminPaymentDto }) {
  const t = useTranslations('admin.payments');
  const locale = useUiLocale();
  const path = `${base}/${encodeURIComponent(row.id)}`;
  const submitted = row.status === 'SUBMITTED';

  return (
    <>
      {submitted && (
        <>
          <ConfirmButton
            testId="approve-payment"
            label={t('approve')}
            confirmLabel={t('approveConfirm')}
            title={t('approveTitle')}
            danger={false}
            buttonProps={{ variant: 'primary' }}
            success={t('approvedToast')}
            description={
              <>
                <span className="block">
                  {t('approveBody', {
                    workspace: row.workspaceName,
                    credit: formatUsd(row.creditUsd, locale),
                    total: formatToman(row.totalToman, locale),
                    reference: row.bankReference ?? '—',
                  })}
                </span>
                {row.referenceUsedElsewhere && (
                  <span className="mt-2 block rounded-md bg-danger-soft px-3 py-2 text-danger">
                    {t('duplicateReferenceWarning')}
                  </span>
                )}
              </>
            }
            action={() => apiData(`${path}/approve`, adminPaymentDtoSchema, { method: 'POST' })}
          />
          <ActionDialog
            testId="reject-payment"
            trigger={t('reject')}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={t('rejectTitle')}
            description={t('rejectBody', { invoice: row.invoiceNumber, workspace: row.workspaceName })}
            fields={[{ name: 'reason', label: t('reason'), type: 'textarea', hint: t('reasonHint') }]}
            toBody={(v) => ({ reason: text(v, 'reason') })}
            schema={rejectPaymentRequestSchema}
            submit={(body) => apiData(`${path}/reject`, adminPaymentDtoSchema, { method: 'POST', body })}
            submitLabel={t('rejectConfirm')}
            danger
            success={t('rejectedToast')}
          />
        </>
      )}
      {row.status === 'APPROVED' && (
        <ActionDialog
          testId="refund-payment"
            trigger={t('refund')}
          triggerProps={{ size: 'sm', variant: 'secondary' }}
          title={t('refundTitle')}
          description={t(row.purpose === 'TOPUP' ? 'refundTopupBody' : 'refundSubscriptionBody', {
            invoice: row.invoiceNumber,
            workspace: row.workspaceName,
          })}
          fields={[
            { name: 'amount', label: t('refundAmount'), type: 'money' },
            { name: 'reason', label: t('reason'), type: 'textarea' },
          ]}
          toBody={(v, idempotencyKey) => ({ amount: money(v, 'amount'), reason: text(v, 'reason'), idempotencyKey })}
          schema={refundRequestSchema}
          submit={(body) => apiData(`${path}/refund`, adminTransactionDtoSchema, { method: 'POST', body })}
          submitLabel={t('refundConfirm')}
          danger
          success={t('refunded')}
        />
      )}
      <Link href={`/admin/payments/${row.id}`} className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
        {t('invoice')}
      </Link>
    </>
  );
}

function Payments() {
  const t = useTranslations('admin.payments');
  const statusLabel = useTranslations('billing.paymentStatus');
  const locale = useUiLocale();
  const [status, setStatus] = useState<PaymentStatus | ''>('SUBMITTED');

  return (
    <>
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <label className="flex items-center gap-2">
            <span className="text-fg-muted">{t('filter')}</span>
            <Select className="w-44" value={status} onChange={(e) => setStatus(e.target.value as PaymentStatus | '')}>
              <option value="">{t('all')}</option>
              {paymentStatusSchema.options.map((value) => (
                <option key={value} value={value}>
                  {statusLabel(value)}
                </option>
              ))}
            </Select>
          </label>
        }
      />
      <Card>
        <PagedTable<AdminPaymentDto>
          label={t('title')}
          queryKey={['admin', 'payments', status]}
          fetchPage={(cursor) => apiPage(base, adminPaymentDtoSchema, { status: status || undefined, cursor })}
          rowKey={(row) => row.id}
          empty={t('empty')}
          emptyBody={t('emptyBody')}
          actions={(row) => <Actions row={row} />}
          columns={[
            {
              header: t('workspace'),
              cell: (row) => (
                <>
                  <span className="font-medium">{row.workspaceName}</span>
                  {row.requestedByEmail && (
                    <span className="block text-xs break-all text-fg-muted">
                      <bdi dir="ltr" className="!whitespace-normal">
                        {row.requestedByEmail}
                      </bdi>
                    </span>
                  )}
                  <span className="block text-xs text-fg-muted">
                    <Ltr>{row.invoiceNumber}</Ltr>
                  </span>
                  <span className="block text-xs text-fg-muted">{formatDateTime(row.createdAt, locale)}</span>
                </>
              ),
            },
            {
              header: t('total'),
              cell: (row) => (
                <>
                  <bdi>{formatToman(row.totalToman, locale)}</bdi>
                  <span className="block text-xs text-fg-muted">
                    {t('beforeTax', { amount: formatToman(row.amountToman, locale) })}
                  </span>
                  <span className="block text-xs text-fg-muted">
                    {t('taxAmount', { amount: formatToman(row.taxToman, locale) })}
                  </span>
                  <span className="block text-xs text-fg-muted">
                    {t('rateLine', { rate: formatToman(row.tomanPerUsd, locale) })}
                  </span>
                </>
              ),
            },
            {
              header: t('credit'),
              cell: (row) => (
                <bdi className="font-medium">{formatUsd(row.creditUsd, locale)}</bdi>
              ),
            },
            {
              header: t('reference'),
              cell: (row) => (
                <>
                  {row.bankReference ? <Ltr>{row.bankReference}</Ltr> : '—'}
                  {row.referenceUsedElsewhere && (
                    <Badge tone="danger" className="mt-1 flex w-fit whitespace-normal">
                      {t('duplicateReference')}
                    </Badge>
                  )}
                  {row.hasProof && (
                    <span className="block text-xs">
                      <ProofLink href={`${base}/${row.id}/proof`} />
                    </span>
                  )}
                </>
              ),
            },
            {
              header: t('status'),
              cell: (row) => (
                <>
                  <PaymentStatusBadge status={row.status} />
                  {row.status === 'REQUESTED' && (
                    <span className="block text-xs text-fg-muted">{t('awaitingReference')}</span>
                  )}
                  {row.decidedByEmail && (
                    <span className="block text-xs break-all text-fg-muted">
                      <bdi dir="ltr" className="!whitespace-normal">
                        {row.decidedByEmail}
                      </bdi>
                    </span>
                  )}
                  {row.rejectionReason && <span className="block text-xs text-danger">{row.rejectionReason}</span>}
                </>
              ),
            },
          ]}
        />
      </Card>
    </>
  );
}

export function AdminPaymentsScreen() {
  return (
    <RequireOperator>
      <Payments />
    </RequireOperator>
  );
}
