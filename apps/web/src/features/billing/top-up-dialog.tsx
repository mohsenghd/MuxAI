'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { MAX_TOPUP_TOMAN, type PaymentDto } from '@muxai/contracts';
import { Button, buttonVariants, Dialog, DialogContent, Field, formatToman, Input, normalizeDigits } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { Link } from '@/i18n/navigation';
import { api } from '@/lib/api/endpoints';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { PaymentSummary } from './payment-summary.tsx';

export const topUpSchema = z.object({
  amountToman: z
    .string()
    .transform(normalizeDigits)
    .refine((v) => /^[1-9]\d{0,14}$/.test(v) && BigInt(v) <= MAX_TOPUP_TOMAN),
});

export function TopUpDialog({ workspaceId, tomanPerUsd }: { workspaceId: string; tomanPerUsd?: string }) {
  const t = useTranslations('billing.topUp');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const message = useErrorMessage();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [payment, setPayment] = useState<PaymentDto | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const form = useForm<z.input<typeof topUpSchema>, unknown, z.output<typeof topUpSchema>>({
    resolver: zodResolver(topUpSchema),
    defaultValues: { amountToman: '' },
  });
  const typed = normalizeDigits(form.watch('amountToman'));

  const change = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setPayment(null);
      setFailure(null);
      form.reset();
    }
  };

  const submit = form.handleSubmit(async ({ amountToman }) => {
    setFailure(null);
    try {
      setPayment(await api.createPayment({ purpose: 'TOPUP', amountToman }));
      await client.invalidateQueries({ queryKey: ['ws', workspaceId, 'payments'] });
    } catch (error) {
      setFailure(message(error));
    }
  });

  return (
    <>
      <Button data-testid="request-topup" onClick={() => setOpen(true)}>
        <Plus aria-hidden="true" />
        {t('request')}
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent title={t('request')} description={payment ? t('created') : t('intro')} closeLabel={common('close')}>
          {payment ? (
            <div className="grid grid-cols-1 gap-4">
              <PaymentSummary payment={payment} />
              <Link href={`/billing/invoice/${payment.id}`} className={buttonVariants()}>
                {t('openInvoice')}
              </Link>
            </div>
          ) : (
            <form className="grid grid-cols-1 gap-4" noValidate onSubmit={submit}>
              <Field
                id="amount"
                label={t('amount')}
                hint={/^\d{1,15}$/.test(typed) && typed !== '' ? formatToman(typed, locale) : t('amountHint')}
                error={form.formState.errors.amountToman && t('amountError')}
              >
                <Input
                  id="amount"
                  dir="ltr"
                  inputMode="numeric"
                  autoComplete="off"
                  aria-invalid={!!form.formState.errors.amountToman}
                  {...form.register('amountToman')}
                />
              </Field>
              {tomanPerUsd && (
                <p className="text-xs text-fg-muted">{t('currentRate', { rate: formatToman(tomanPerUsd, locale) })}</p>
              )}
              {failure && (
                <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
                  {failure}
                </p>
              )}
              <Button type="submit" data-testid="request-topup-submit" loading={form.formState.isSubmitting}>
                {t('createInvoice')}
              </Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
