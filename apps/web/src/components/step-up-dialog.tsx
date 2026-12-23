'use client';

// Mounted once. The API client calls it when a sensitive action answers SECOND_FACTOR_STEP_UP, so
// every screen gets the code step without knowing about it.
import { secondFactorCodeRequestSchema, secondFactorDtoSchema } from '@muxai/contracts';
import { Button, Dialog, DialogContent, Field, Input, normalizeDigits } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiData, setStepUpHandler } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';

export function StepUpDialog() {
  const [open, setOpen] = useState(false);
  const answer = useRef<((proven: boolean) => void) | null>(null);

  const finish = (proven: boolean) => {
    answer.current?.(proven);
    answer.current = null;
    setOpen(false);
  };

  useEffect(() => {
    setStepUpHandler(
      () =>
        new Promise<boolean>((resolve) => {
          answer.current = resolve;
          setOpen(true);
        }),
    );
    return () => setStepUpHandler(null);
  }, []);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && finish(false)}>
      {open && <StepUpForm done={finish} />}
    </Dialog>
  );
}

function StepUpForm({ done }: { done: (proven: boolean) => void }) {
  const t = useTranslations('common.stepUp');
  const tc = useTranslations('common');
  const message = useErrorMessage();
  const [code, setCode] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = secondFactorCodeRequestSchema.safeParse({ code: normalizeDigits(code) });
    if (!parsed.success) return setFailure(tc('invalidInput'));
    setBusy(true);
    setFailure(null);
    try {
      await apiData('/api/me/second-factor/verify', secondFactorDtoSchema, { method: 'POST', body: parsed.data });
      done(true);
    } catch (error) {
      setFailure(message(error));
      setBusy(false);
    }
  };

  return (
    <DialogContent title={t('title')} description={t('body')} closeLabel={tc('close')} onInteractOutside={(e) => e.preventDefault()}>
      <form className="grid gap-4" noValidate onSubmit={submit}>
        <Field id="step-up-code" label={t('code')} hint={t('codeHint')}>
          <Input id="step-up-code" data-testid="step-up-code" dir="ltr" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
        </Field>
        {failure && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
            {failure}
          </p>
        )}
        <Button type="submit" data-testid="step-up-submit" loading={busy}>
          {t('confirm')}
        </Button>
      </form>
    </DialogContent>
  );
}
