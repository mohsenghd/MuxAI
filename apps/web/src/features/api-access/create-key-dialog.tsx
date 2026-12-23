'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { formatNanoUsd, usdDecimalToNano, type CreatedApiKeyDto } from '@muxai/contracts';
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  formatDate,
  Input,
  Ltr,
  normalizeDigits,
  Select,
} from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { FailureText } from '@/components/failure-text';
import { SecretBox } from '@/components/secret-box';
import { api } from '@/lib/api/endpoints';
import { useMembers, useModels } from '@/lib/api/options';
import { invalidPaths, useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';

function isUsdLimit(value: string): boolean {
  if (value === '') return true;
  try {
    return usdDecimalToNano(value) > 0n;
  } catch {
    return false;
  }
}

/** The chosen day counts until its last second in the user's time zone. */
function endOfDay(day: string): Date {
  return new Date(`${day}T23:59:59`);
}

export const keyFormSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    expiresOn: z.string().refine((v) => v === '' || endOfDay(v).getTime() > Date.now()),
    spendingLimit: z.string().transform(normalizeDigits).refine(isUsdLimit),
    restrictModels: z.boolean(),
    ownerUserId: z.string().optional(),
    allowedModels: z.array(z.string()),
  })
  .refine((v) => !v.restrictModels || v.allowedModels.length > 0, { path: ['allowedModels'] });

type FormInput = z.input<typeof keyFormSchema>;
type FormOutput = z.output<typeof keyFormSchema>;

function CreateKeyForm({
  workspaceId,
  isAdmin,
  onCreated,
}: {
  workspaceId: string;
  isAdmin: boolean;
  onCreated: (c: CreatedApiKeyDto) => void;
}) {
  const t = useTranslations('api');
  const locale = useUiLocale();
  const message = useErrorMessage();
  const [failure, setFailure] = useState<string | null>(null);
  const models = useModels(workspaceId);
  const members = useMembers(workspaceId, isAdmin);
  const form = useForm<FormInput, unknown, FormOutput>({
    resolver: zodResolver(keyFormSchema),
    defaultValues: { name: '', expiresOn: '', spendingLimit: '', ownerUserId: '', restrictModels: false, allowedModels: [] },
  });
  const { errors, isSubmitting } = form.formState;
  const restrict = form.watch('restrictModels');
  const expiresOn = form.watch('expiresOn');

  const submit = form.handleSubmit(async (values) => {
    setFailure(null);
    try {
      // Called directly (not through a mutation cache) so the secret is held only by this screen.
      const created = await api.createApiKey({
        name: values.name,
        expiresAt: values.expiresOn ? endOfDay(values.expiresOn).toISOString() : null,
        spendingLimit: values.spendingLimit ? formatNanoUsd(usdDecimalToNano(values.spendingLimit)) : null,
        allowedModels: values.restrictModels ? values.allowedModels : null,
        ...(values.ownerUserId ? { ownerUserId: values.ownerUserId } : {}),
      });
      onCreated(created);
    } catch (error) {
      // The server's bound on the amount is reported on the field itself.
      if (invalidPaths(error).includes('spendingLimit')) form.setError('spendingLimit', { type: 'server' });
      else setFailure(message(error));
    }
  });

  return (
    <form className="grid grid-cols-1 gap-4" noValidate onSubmit={submit}>
      <Field id="key-name" label={t('name')} hint={t('nameHint')} error={errors.name && t('nameError')}>
        <Input id="key-name" autoComplete="off" aria-invalid={!!errors.name} {...form.register('name')} />
      </Field>
      <Field
        id="key-expiry"
        label={t('expiryOptional')}
        hint={expiresOn ? t('expiresOnDate', { date: formatDate(endOfDay(expiresOn).toISOString(), locale) }) : t('expiryHint')}
        error={errors.expiresOn && t('expiryError')}
      >
        <Input id="key-expiry" type="date" dir="ltr" aria-invalid={!!errors.expiresOn} {...form.register('expiresOn')} />
      </Field>
      <Field id="key-limit" label={t('limitOptional')} hint={t('limitHint')} error={errors.spendingLimit && t('limitError')}>
        <Input
          id="key-limit"
          dir="ltr"
          inputMode="decimal"
          autoComplete="off"
          aria-invalid={!!errors.spendingLimit}
          {...form.register('spendingLimit')}
        />
      </Field>
      {isAdmin && (
        <Field id="key-owner" label={t('owner')} hint={t('ownerHint')}>
          <Select id="key-owner" {...form.register('ownerUserId')}>
            <option value="">{t('serviceKey')}</option>
            {members.data?.filter((m) => m.status === 'ACTIVE').map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.name} ({m.email})
              </option>
            ))}
          </Select>
        </Field>
      )}
      <fieldset className="grid gap-2">
        <legend className="mb-1 font-medium">{t('models')}</legend>
        <label className="flex items-center gap-2">
          <Checkbox {...form.register('restrictModels')} />
          {t('restrictModels')}
        </label>
        {restrict && (
          <div className="max-h-40 overflow-y-auto rounded-md border border-border p-2">
            {models.data?.map((model) => (
              <label key={model.id} className="flex items-center gap-2 py-1">
                <Checkbox value={model.id} {...form.register('allowedModels')} />
                <Ltr>{model.id}</Ltr>
              </label>
            ))}
            {models.isPending && <p className="text-fg-muted">{t('loadingModels')}</p>}
            {models.data?.length === 0 && <p className="text-fg-muted">{t('noModels')}</p>}
            {models.error && <p className="text-danger">{message(models.error)}</p>}
          </div>
        )}
        {errors.allowedModels && (
          <p role="alert" className="text-xs text-danger">
            {t('modelsError')}
          </p>
        )}
      </fieldset>
      {failure && (
        <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
          <FailureText text={failure} />
        </p>
      )}
      <Button type="submit" data-testid="create-api-key-submit" loading={isSubmitting}>
        {t('create')}
      </Button>
    </form>
  );
}

export function CreateKeyDialog({ workspaceId, isAdmin }: { workspaceId: string; isAdmin: boolean }) {
  const t = useTranslations('api');
  const common = useTranslations('common');
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<CreatedApiKeyDto | null>(null);

  const close = () => {
    setOpen(false);
    setCreated(null);
  };

  return (
    <>
      <Button data-testid="create-api-key" onClick={() => setOpen(true)}>
        <Plus aria-hidden="true" />
        {t('newKey')}
      </Button>
      <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
        <DialogContent
          title={created ? t('secretTitle') : t('newKey')}
          closeLabel={common('close')}
          // The secret cannot be recovered, so an outside click must not discard it.
          onInteractOutside={(event) => created && event.preventDefault()}
        >
          {created ? (
            <div className="grid grid-cols-1 gap-4">
              <SecretBox value={created.secret} warning={t('secretWarning')} />
              <Button onClick={close}>{t('secretStored')}</Button>
            </div>
          ) : (
            <CreateKeyForm
              workspaceId={workspaceId}
              isAdmin={isAdmin}
              onCreated={(result) => {
                setCreated(result);
                void client.invalidateQueries({ queryKey: ['ws', workspaceId, 'api-keys'] });
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
