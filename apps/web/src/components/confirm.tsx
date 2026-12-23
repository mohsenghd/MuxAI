'use client';

import { AlertDialog, AlertDialogCancel, AlertDialogContent, Button, toast, type ButtonProps } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { FailureText, isEnrolmentRefusal } from './failure-text.tsx';
import { useErrorMessage } from '@/lib/errors';
import { accountOfRefusal, RefusalAccountLink } from './refusal-account.tsx';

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
  // A refusal that names another subscription stays in the dialog, where its link can be followed.
  const [refusal, setRefusal] = useState<unknown>(null);

  const run = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      await action();
      await client.invalidateQueries();
      if (success) toast.success(success);
      setOpen(false);
    } catch (error) {
      // Refusals with something to follow stay in the dialog; a toast would take the link away.
      if (accountOfRefusal(error) || isEnrolmentRefusal(error)) setRefusal(error);
      else toast.error(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button size="sm" variant="secondary" {...buttonProps} data-testid={testId} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          setRefusal(null);
          setOpen(next);
        }}
      >
        <AlertDialogContent title={title} description={description}>
          {refusal !== null && (
            <div role="alert" className="grid w-full gap-1 rounded-md bg-danger-soft px-3 py-2 text-danger">
              <span>
                <FailureText text={message(refusal)} />
              </span>
              <RefusalAccountLink error={refusal} />
            </div>
          )}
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
