'use client';

// A key or reference of an archived subscription can move to another one, with a stated reason.
import { setSupplyCredentialSchema, supplyCredentialSchema } from '@muxai/contracts';
import { Button, Field, Textarea, toast } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { FailureText } from '@/components/failure-text';
import { RefusalAccountLink } from '@/components/refusal-account';
import { ApiError, apiData } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';

export const offersTakeOver = (error: unknown): boolean =>
  error instanceof ApiError && (error.details?.reason as { code?: unknown } | undefined)?.code === 'CREDENTIAL_OF_ARCHIVED_ACCOUNT';

const reasonSchema = setSupplyCredentialSchema.shape.takeOver.unwrap().shape.reason;

/**
 * The second step of a refused store or link. `body` is the refused request (it may hold the typed
 * secret) and lives only as long as the dialog; it is sent again with the reason.
 */
export function TakeOverStep({ refusal, body, url, method, close }: { refusal: unknown; body: object; url: string; method: 'PUT' | 'POST'; close: () => void }) {
  const t = useTranslations('supply.takeOver');
  const tc = useTranslations('common');
  const message = useErrorMessage();
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = reasonSchema.safeParse(reason);
    setMissing(!parsed.success);
    if (!parsed.success) return;
    setBusy(true);
    setFailure(null);
    try {
      await apiData(url, supplyCredentialSchema, { method, body: { ...body, takeOver: { reason: parsed.data } } });
      await client.invalidateQueries();
      toast.success(t('done'));
      close();
    } catch (error) {
      setFailure(error);
      setBusy(false);
    }
  };

  return (
    <form className="grid gap-4" noValidate onSubmit={submit} data-testid="take-over">
      <p>{message(refusal)}</p>
      <RefusalAccountLink error={refusal} />
      <p className="rounded-md bg-warning-soft px-3 py-2 text-warning">{t('consequence')}</p>
      <Field id="take-over-reason" label={t('reason')} error={missing ? t('reasonRequired') : undefined}>
        <Textarea id="take-over-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {failure !== null && (
        <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
          <FailureText text={message(failure)} />
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="danger" loading={busy} data-testid="take-over-submit">
          {t('confirm')}
        </Button>
        <Button type="button" variant="secondary" onClick={close}>
          {tc('cancel')}
        </Button>
      </div>
    </form>
  );
}
