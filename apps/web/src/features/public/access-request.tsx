'use client';

import { createAccessRequestSchema } from '@muxai/contracts';
import { Button, Card, CardBody, CardHeader, Field, Input, Textarea } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { z } from 'zod';
import { apiData } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';

const FIELDS = ['company', 'name', 'email', 'message'] as const;
type FieldName = (typeof FIELDS)[number];

/** Public form. It creates no account; an operator follows up. */
export function AccessRequestForm() {
  const t = useTranslations('public.request');
  const message = useErrorMessage();
  const [values, setValues] = useState<Record<FieldName, string>>({ company: '', name: '', email: '', message: '' });
  const [invalid, setInvalid] = useState<string[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFailure(null);
    const parsed = createAccessRequestSchema.safeParse(values);
    if (!parsed.success) return setInvalid(parsed.error.issues.map((i) => i.path.join('.')));
    setInvalid([]);
    setBusy(true);
    try {
      await apiData('/api/public/access-requests', z.unknown(), { method: 'POST', body: parsed.data, csrf: false });
      setSent(true);
    } catch (error) {
      setFailure(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card id="request-access">
      <CardHeader title={t('title')} description={t('hint')} />
      <CardBody>
        {sent ? (
          <p role="status">{t('sent')}</p>
        ) : (
          <form className="grid grid-cols-1 gap-3" noValidate onSubmit={submit}>
            {FIELDS.map((name) => {
              const props = {
                id: `request-${name}`,
                name,
                value: values[name],
                'aria-invalid': invalid.includes(name) || undefined,
                onChange: (e: { target: { value: string } }) => setValues((v) => ({ ...v, [name]: e.target.value })),
              };
              return (
                <Field key={name} id={props.id} label={t(name)} error={invalid.includes(name) ? t('invalid') : null}>
                  {name === 'message' ? (
                    <Textarea {...props} maxLength={2000} />
                  ) : (
                    <Input
                      {...props}
                      type={name === 'email' ? 'email' : 'text'}
                      dir={name === 'email' ? 'ltr' : undefined}
                      autoComplete={name === 'email' ? 'email' : name === 'name' ? 'name' : 'organization'}
                      required
                    />
                  )}
                </Field>
              );
            })}
            {failure && (
              <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
                {failure}
              </p>
            )}
            <Button type="submit" data-testid="request-access-submit" loading={busy}>
              {t('send')}
            </Button>
          </form>
        )}
      </CardBody>
    </Card>
  );
}
