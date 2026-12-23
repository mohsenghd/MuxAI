'use client';

import {
  invoiceDtoSchema,
  paymentDtoSchema,
  submitPaymentRequestSchema,
  type InvoiceDto,
  type PaymentDto,
} from '@muxai/contracts';
import { Button, buttonVariants, Card, CardBody, CardHeader, Field, formatDateTime, formatInteger, Input, Logo, Ltr, toast } from '@muxai/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Printer, Upload } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { ActionDialog, text } from '@/components/action-dialog';
import { QueryState } from '@/components/page';
import { RequireOperator, RequireWorkspace } from '@/components/require';
import { Status } from '@/components/status';
import { Link } from '@/i18n/navigation';
import { API_URL, apiData } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { PaymentSummary } from './payment-summary.tsx';

const MAX_PROOF_BYTES = 5 * 1024 * 1024;
const PROOF_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];

function ProofUpload({ payment }: { payment: PaymentDto }) {
  const t = useTranslations('billing.invoice');
  const message = useErrorMessage();
  const client = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (event: FormEvent) => {
    event.preventDefault();
    if (!file || !PROOF_TYPES.includes(file.type) || file.size > MAX_PROOF_BYTES) return setError(t('proofInvalid'));
    setBusy(true);
    setError(null);
    try {
      const body = new FormData();
      body.set('file', file);
      await apiData(`/api/billing/payments/${payment.id}/proof`, paymentDtoSchema, { method: 'POST', body });
      await client.invalidateQueries();
      toast.success(t('proofUploaded'));
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="print:hidden">
      <CardHeader title={t('proofTitle')} description={t('proofHint')} />
      <CardBody>
        <form className="grid max-w-md gap-3" noValidate onSubmit={upload}>
          {payment.hasProof && <ProofLink href={`/api/billing/payments/${payment.id}/proof`} />}
          <Field id="proof" label={payment.hasProof ? t('proofReplace') : t('proofFile')} error={error}>
            <Input
              id="proof"
              type="file"
              accept=".pdf,.png,.jpg,.jpeg"
              className="py-1"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </Field>
          <Button type="submit" variant="secondary" loading={busy} disabled={!file}>
            <Upload aria-hidden="true" />
            {t('proofUpload')}
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}

/** A plain GET navigation; the session cookie authorizes the download. */
export function ProofLink({ href }: { href: string }) {
  const t = useTranslations('billing.invoice');
  return (
    <a href={`${API_URL}${href}`} target="_blank" rel="noreferrer" className="text-accent underline underline-offset-4">
      {t('proofView')}
    </a>
  );
}

/** Operator-configured identity or bank details; a null field was never filled in, so nothing is invented. */
function Party({ title, empty, rows }: { title: string; empty: string; rows: [string, string | null, boolean?][] }) {
  const filled = rows.filter((row): row is [string, string, boolean?] => row[1] !== null);
  return (
    <section className="min-w-0 rounded-md border border-border p-3">
      <h2 className="mb-2 font-medium">{title}</h2>
      {filled.length === 0 ? (
        <p className="text-fg-muted">{empty}</p>
      ) : (
        <dl className="grid gap-1">
          {filled.map(([label, value, ltr]) => (
            <div key={label}>
              <dt className="text-xs text-fg-muted">{label}</dt>
              <dd className="[overflow-wrap:anywhere]">{ltr ? <Ltr>{value}</Ltr> : <bdi>{value}</bdi>}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function Document({ invoice }: { invoice: InvoiceDto }) {
  const t = useTranslations('billing.invoice');
  const locale = useUiLocale();
  const { payment, customer, line, seller, payee } = invoice;
  return (
    <Card className="print:border-0 print:shadow-none">
      <CardBody className="grid grid-cols-1 gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <Logo />
            <h1 className="mt-3 text-lg font-semibold">{t('title')}</h1>
            <p className="text-xs text-fg-muted">{t('notice')}</p>
          </div>
          <Status value={payment.status} />
        </div>
        <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
          {[
            [t('number'), <Ltr key="n">{payment.invoiceNumber}</Ltr>],
            [t('issued'), formatDateTime(payment.createdAt, locale)],
            [t('customer'), customer.name],
            [
              t('item'),
              line.purpose === 'TOPUP'
                ? t('itemTopup')
                : t('itemSubscription', {
                    plan: line.planName ?? '',
                    interval: line.interval === 'ANNUAL' ? t('annual') : t('monthly'),
                    seats: formatInteger(line.seatCount ?? 0, locale),
                  }),
            ],
            ...(payment.bankReference ? [[t('bankReference'), <Ltr key="r">{payment.bankReference}</Ltr>] as const] : []),
            ...(payment.decidedAt ? [[t('decided'), formatDateTime(payment.decidedAt, locale)] as const] : []),
          ].map(([label, value]) => (
            <div key={label as string}>
              <dt className="text-xs text-fg-muted">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Party
            title={t('seller')}
            empty={t('notConfigured')}
            rows={[
              [t('legalName'), seller.legalName],
              [t('address'), seller.address],
              [t('taxId'), seller.taxId, true],
            ]}
          />
          <Party
            title={t('payee')}
            empty={t('notConfigured')}
            rows={[
              [t('bankName'), payee.bankName],
              [t('accountHolder'), payee.accountHolder],
              [t('accountNumber'), payee.accountNumber, true],
              [t('iban'), payee.iban, true],
            ]}
          />
        </div>
        <PaymentSummary payment={payment} />
        {payment.rejectionReason && (
          <p className="rounded-md bg-danger-soft px-3 py-2 text-danger">{t('rejected', { reason: payment.rejectionReason })}</p>
        )}
        {payment.status === 'SUBMITTED' && <p className="text-fg-muted">{t('waiting')}</p>}
      </CardBody>
    </Card>
  );
}

function Invoice({ paymentId, admin }: { paymentId: string; admin: boolean }) {
  const t = useTranslations('billing.invoice');
  const base = admin ? '/api/admin/payments' : '/api/billing/payments';
  const invoice = useQuery({
    queryKey: ['ws', admin ? 'admin' : 'own', 'invoice', paymentId],
    queryFn: () => apiData(`${base}/${encodeURIComponent(paymentId)}/invoice`, invoiceDtoSchema),
  });

  return (
    <div className="mx-auto grid max-w-2xl grid-cols-1 gap-4">
      <div className="flex flex-wrap justify-between gap-2 print:hidden">
        <Link href={admin ? '/admin/payments' : '/billing'} className={buttonVariants({ variant: 'ghost' })}>
          {t('back')}
        </Link>
        <Button variant="secondary" onClick={() => window.print()} disabled={!invoice.data}>
          <Printer aria-hidden="true" />
          {t('print')}
        </Button>
      </div>
      <QueryState query={invoice} rows={6}>
        {(data) => (
          <>
            <Document invoice={data} />
            {!admin && data.payment.status === 'REQUESTED' && (
              <Card className="print:hidden">
                <CardHeader title={t('referenceTitle')} description={t('referenceHint')} />
                <CardBody>
                  <ActionDialog
                    testId="submit-reference"
            trigger={t('referenceTitle')}
                    title={t('referenceTitle')}
                    submitLabel={t('submit')}
                    success={t('submitted')}
                    fields={[{ name: 'bankReference', label: t('bankReference'), ltr: true, hint: t('referenceError') }]}
                    toBody={(v) => ({ bankReference: text(v, 'bankReference') })}
                    schema={submitPaymentRequestSchema}
                    submit={(body) => apiData(`${base}/${data.payment.id}/submit`, paymentDtoSchema, { method: 'POST', body })}
                  />
                </CardBody>
              </Card>
            )}
            {!admin && (data.payment.status === 'REQUESTED' || data.payment.status === 'SUBMITTED') && (
              <ProofUpload payment={data.payment} />
            )}
            {admin && data.payment.hasProof && <ProofLink href={`${base}/${data.payment.id}/proof`} />}
          </>
        )}
      </QueryState>
    </div>
  );
}

export function InvoiceScreen({ paymentId }: { paymentId: string }) {
  return <RequireWorkspace>{() => <Invoice paymentId={paymentId} admin={false} />}</RequireWorkspace>;
}

export function AdminInvoiceScreen({ paymentId }: { paymentId: string }) {
  return (
    <RequireOperator>
      <Invoice paymentId={paymentId} admin />
    </RequireOperator>
  );
}
