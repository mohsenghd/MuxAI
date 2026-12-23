'use client';

import { paymentStatusSchema, type AdminPaymentDto, type PaymentStatus } from '@muxai/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  EmptyState,
  Field,
  formatDateTime,
  formatToman,
  formatUsd,
  LoadMore,
  Ltr,
  Select,
  Table,
  Td,
  Textarea,
  Th,
  toast,
} from '@muxai/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CreditCard } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { api } from '@/lib/api/endpoints';
import { usePagedList } from '@/lib/api/queries';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { PaymentStatusBadge } from '../billing/status.tsx';

function RejectDialog({ payment, onClose }: { payment: AdminPaymentDto | null; onClose: () => void }) {
  const t = useTranslations('admin.payments');
  const common = useTranslations('common');
  const message = useErrorMessage();
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const reject = useMutation({
    mutationFn: (input: { id: string; reason: string }) => api.rejectPayment(input.id, input.reason),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['admin', 'payments'] });
      toast.success(t('rejectedToast'));
      setReason('');
      onClose();
    },
    onError: (error) => toast.error(message(error)),
  });

  return (
    <Dialog open={payment !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t('rejectTitle')}
        description={t('rejectBody', { invoice: payment?.invoiceNumber ?? '', workspace: payment?.workspaceName ?? '' })}
        closeLabel={common('close')}
      >
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (payment && reason.trim()) reject.mutate({ id: payment.id, reason: reason.trim() });
          }}
        >
          <Field id="reason" label={t('reason')} hint={t('reasonHint')}>
            <Textarea id="reason" required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <Button type="submit" variant="danger" loading={reject.isPending} disabled={!reason.trim()}>
            {t('rejectConfirm')}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Payments() {
  const t = useTranslations('admin.payments');
  const statusLabel = useTranslations('billing.paymentStatus');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const message = useErrorMessage();
  const client = useQueryClient();
  const [status, setStatus] = useState<PaymentStatus | ''>('SUBMITTED');
  const [approving, setApproving] = useState<AdminPaymentDto | null>(null);
  const [rejecting, setRejecting] = useState<AdminPaymentDto | null>(null);
  const list = usePagedList(['admin', 'payments', status], (cursor) => api.adminPayments(status || undefined, cursor));
  const approve = useMutation({
    mutationFn: api.approvePayment,
    onSuccess: async () => {
      // Approval changes wallet balances, which an operator may also be viewing.
      await client.invalidateQueries({ queryKey: ['admin', 'payments'] });
      void client.invalidateQueries({ queryKey: ['ws'] });
      setApproving(null);
      toast.success(t('approvedToast'));
    },
    onError: (error) => toast.error(message(error)),
  });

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
        <QueryState query={{ data: list.rows, error: list.error, refetch: list.refetch }}>
          {(rows) =>
            rows.length === 0 ? (
              <EmptyState icon={CreditCard} title={t('empty')} description={t('emptyBody')} />
            ) : (
              <>
                <Table label={t('title')}>
                  <thead>
                    <tr>
                      <Th>{t('workspace')}</Th>
                      <Th>{t('total')}</Th>
                      <Th>{t('credit')}</Th>
                      <Th>{t('rate')}</Th>
                      <Th>{t('reference')}</Th>
                      <Th>{t('status')}</Th>
                      <Th>{t('invoice')}</Th>
                      <Th>
                        <span className="sr-only">{common('actions')}</span>
                      </Th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <Td>
                          <span className="font-medium">{row.workspaceName}</span>
                          {row.requestedByEmail && (
                            <span className="block text-xs text-fg-muted">
                              <bdi dir="ltr">{row.requestedByEmail}</bdi>
                            </span>
                          )}
                        </Td>
                        <Td>
                          <bdi>{formatToman(row.totalToman, locale)}</bdi>
                          <span className="block text-xs text-fg-muted">
                            {t('beforeTax', { amount: formatToman(row.amountToman, locale) })}
                          </span>
                          <span className="block text-xs text-fg-muted">
                            {t('taxAmount', { amount: formatToman(row.taxToman, locale) })}
                          </span>
                        </Td>
                        <Td className="font-medium">
                          <bdi>{formatUsd(row.creditUsd, locale)}</bdi>
                        </Td>
                        <Td>
                          <bdi>{formatToman(row.tomanPerUsd, locale)}</bdi>
                        </Td>
                        <Td>
                          {row.bankReference ? <Ltr>{row.bankReference}</Ltr> : '—'}
                          {row.referenceUsedElsewhere && (
                            <Badge tone="danger" className="mt-1 flex w-fit whitespace-normal">
                              {t('duplicateReference')}
                            </Badge>
                          )}
                        </Td>
                        <Td>
                          <PaymentStatusBadge status={row.status} />
                          {row.decidedByEmail && (
                            <span className="block text-xs text-fg-muted">
                              <bdi dir="ltr">{row.decidedByEmail}</bdi>
                            </span>
                          )}
                          {row.rejectionReason && <span className="block text-xs text-danger">{row.rejectionReason}</span>}
                        </Td>
                        <Td>
                          <Ltr>{row.invoiceNumber}</Ltr>
                          <span className="block text-xs text-fg-muted">{formatDateTime(row.createdAt, locale)}</span>
                        </Td>
                        <Td className="bg-surface sm:sticky sm:end-0 text-end">
                          {(row.status === 'SUBMITTED' || row.status === 'REQUESTED') && (
                            <>
                              <div className="flex justify-end gap-2">
                                <Button size="sm" disabled={row.status !== 'SUBMITTED'} onClick={() => setApproving(row)}>
                                  {t('approve')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={row.status !== 'SUBMITTED'}
                                  onClick={() => setRejecting(row)}
                                >
                                  {t('reject')}
                                </Button>
                              </div>
                              {row.status === 'REQUESTED' && (
                                <span className="block text-xs text-fg-muted">{t('awaitingReference')}</span>
                              )}
                            </>
                          )}
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
                <LoadMore
                  hasMore={list.hasNextPage}
                  loading={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}
                  label={common('loadMore')}
                />
              </>
            )
          }
        </QueryState>
      </Card>
      <AlertDialog open={approving !== null} onOpenChange={(open) => !open && setApproving(null)}>
        <AlertDialogContent
          title={t('approveTitle')}
          description={
            approving && (
              <>
                <p>
                  {t('approveBody', {
                    workspace: approving.workspaceName,
                    credit: formatUsd(approving.creditUsd, locale),
                    total: formatToman(approving.totalToman, locale),
                    reference: approving.bankReference ?? '—',
                  })}
                </p>
                {approving.referenceUsedElsewhere && (
                  <p className="mt-2 rounded-md bg-danger-soft px-3 py-2 text-danger">{t('duplicateReferenceWarning')}</p>
                )}
              </>
            )
          }
        >
          <AlertDialogCancel asChild>
            <Button variant="secondary">{common('cancel')}</Button>
          </AlertDialogCancel>
          <Button loading={approve.isPending} onClick={() => approving && approve.mutate(approving.id)}>
            {t('approveConfirm')}
          </Button>
        </AlertDialogContent>
      </AlertDialog>
      <RejectDialog payment={rejecting} onClose={() => setRejecting(null)} />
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
