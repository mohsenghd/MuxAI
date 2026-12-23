'use client';

import { AlertDialog, AlertDialogCancel, AlertDialogContent, Button, toast, type ButtonProps } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { useErrorMessage } from '@/lib/errors';

/** Confirmation for destructive and financial actions. */
export function ConfirmButton({
  label,
  title,
  description,
  confirmLabel,
  danger = true,
  success,
  action,
  buttonProps,
  testId,
}: {
  testId?: string;
  label: ReactNode;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  success?: string;
  action: () => Promise<unknown>;
  buttonProps?: Omit<ButtonProps, 'onClick' | 'children'>;
}) {
  const t = useTranslations('common');
  const message = useErrorMessage();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      await action();
      await client.invalidateQueries();
      if (success) toast.success(success);
      setOpen(false);
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button size="sm" variant="secondary" {...buttonProps} data-testid={testId} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent title={title} description={description}>
          <AlertDialogCancel asChild>
            <Button variant="secondary">{t('cancel')}</Button>
          </AlertDialogCancel>
          <Button data-testid={testId && `${testId}-confirm`} variant={danger ? 'danger' : 'primary'} loading={busy} onClick={() => void run()}>
            {confirmLabel ?? (typeof label === 'string' ? label : title)}
          </Button>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
