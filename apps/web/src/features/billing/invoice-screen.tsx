'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { submitPaymentRequestSchema, type SubmitPaymentRequest } from '@muxai/contracts';
import { Button, buttonVariants, Card, CardBody, CardHeader, Field, formatDateTime, Input, Logo, Ltr, toast } from '@muxai/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useForm } from 'react-hook-form';
import { QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { api } from '@/lib/api/endpoints';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { PaymentSummary } from './payment-summary.tsx';
import { PaymentStatusBadge } from './status.tsx';

function ReferenceForm({ workspaceId, paymentId }: { workspaceId: string; paymentId: string }) {
  const t = useTranslations('billing.invoice');
  const message = useErrorMessage();
  const client = useQueryClient();
  const form = useForm<SubmitPaymentRequest>({
    resolver: zodResolver(submitPaymentRequestSchema),
    defaultValues: { bankReference: '' },
  });
  const submit = useMutation({
    mutationFn: (values: SubmitPaymentRequest) => api.submitPayment(paymentId, values),
    onSuccess: async (payment) => {
      client.setQueryData(['ws', workspaceId, 'payment', paymentId], payment);
      await client.invalidateQueries({ queryKey: ['ws', workspaceId, 'payments'] });
      toast.success(t('submitted'));
    },
  });
  const error = form.formState.errors.bankReference;

  return (
    <Card className="print:hidden">
      <CardHeader title={t('referenceTitle')} description={t('referenceHint')} />
      <CardBody>
        <form className="grid max-w-md gap-3" noValidate onSubmit={form.handleSubmit((v) => submit.mutate(v))}>
          <Field id="reference" label={t('bankReference')} error={error && t('referenceError')}>
            <Input id="reference" dir="ltr" autoComplete="off" aria-invalid={!!error} {...form.register('bankReference')} />
          </Field>
          {submit.error && (
            <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
              {message(submit.error)}
            </p>
          )}
          <Button type="submit" loading={submit.isPending}>
            {t('submit')}
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}

function Invoice({ workspaceId, workspaceName, paymentId }: { workspaceId: string; workspaceName: string; paymentId: string }) {
  const t = useTranslations('billing.invoice');
  const locale = useUiLocale();
  const payment = useQuery({
    queryKey: ['ws', workspaceId, 'payment', paymentId],
    queryFn: () => api.payment(paymentId),
  });

  return (
    <div className="mx-auto grid max-w-2xl grid-cols-1 gap-4">
      <div className="flex flex-wrap justify-between gap-2 print:hidden">
        <Link href="/billing" className={buttonVariants({ variant: 'ghost' })}>
          {t('back')}
        </Link>
        <Button variant="secondary" onClick={() => window.print()} disabled={!payment.data}>
          <Printer aria-hidden="true" />
          {t('print')}
        </Button>
      </div>
      <QueryState query={payment} rows={6}>
        {(data) => (
          <>
            <Card className="print:border-0 print:shadow-none">
              <CardBody className="grid grid-cols-1 gap-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <Logo />
                    <h1 className="mt-3 text-lg font-semibold">{t('title')}</h1>
                    <p className="text-xs text-fg-muted">{t('notice')}</p>
                  </div>
                  <PaymentStatusBadge status={data.status} />
                </div>
                <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                  <div>
                    <dt className="text-xs text-fg-muted">{t('number')}</dt>
                    <dd>
                      <Ltr>{data.invoiceNumber}</Ltr>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-fg-muted">{t('issued')}</dt>
                    <dd>{formatDateTime(data.createdAt, locale)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-fg-muted">{t('customer')}</dt>
                    <dd>{workspaceName}</dd>
                  </div>
                  {data.bankReference && (
                    <div>
                      <dt className="text-xs text-fg-muted">{t('bankReference')}</dt>
                      <dd>
                        <Ltr>{data.bankReference}</Ltr>
                      </dd>
                    </div>
                  )}
                  {data.decidedAt && (
                    <div>
                      <dt className="text-xs text-fg-muted">{t('decided')}</dt>
                      <dd>{formatDateTime(data.decidedAt, locale)}</dd>
                    </div>
                  )}
                </dl>
                <PaymentSummary payment={data} />
                {data.rejectionReason && (
                  <p className="rounded-md bg-danger-soft px-3 py-2 text-danger">
                    {t('rejected', { reason: data.rejectionReason })}
                  </p>
                )}
                {data.status === 'SUBMITTED' && <p className="text-fg-muted">{t('waiting')}</p>}
              </CardBody>
            </Card>
            {data.status === 'REQUESTED' && <ReferenceForm workspaceId={workspaceId} paymentId={data.id} />}
          </>
        )}
      </QueryState>
    </div>
  );
}

export function InvoiceScreen({ paymentId }: { paymentId: string }) {
  return (
    <RequireWorkspace>
      {(ws) => <Invoice workspaceId={ws.id} workspaceName={ws.name} paymentId={paymentId} />}
    </RequireWorkspace>
  );
}
