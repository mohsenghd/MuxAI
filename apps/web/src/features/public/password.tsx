'use client';

import {
  PASSWORD_MIN_LENGTH,
  passwordResetConfirmSchema,
  passwordResetRequestedSchema,
  passwordResetRequestSchema,
  type PasswordResetRequested,
} from '@muxai/contracts';
import { buttonVariants } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { ActionDialog, text } from '@/components/action-dialog';
import { Link } from '@/i18n/navigation';
import { apiData } from '@/lib/api/client';
import { PublicFrame } from './public-frame.tsx';
import { useFragmentToken } from './token.ts';

export function ForgotPasswordScreen() {
  const t = useTranslations('public.reset');
  const [sent, setSent] = useState<PasswordResetRequested | null>(null);
  return (
    <PublicFrame title={t('requestTitle')} description={t('requestHint')}>
      {sent ? (
        <p role="status">{t(sent.delivery === 'dev_mailbox' ? 'deliveryMailbox' : 'deliveryNone')}</p>
      ) : (
        <ActionDialog
          trigger={t('request')}
          title={t('requestTitle')}
          submitLabel={t('request')}
          fields={[{ name: 'email', label: t('email'), type: 'email' }]}
          toBody={(v) => ({ email: text(v, 'email') })}
          schema={passwordResetRequestSchema}
          submit={(body) =>
            apiData('/api/auth/password-reset/request', passwordResetRequestedSchema, { method: 'POST', body, csrf: false })
          }
          onDone={setSent}
        />
      )}
      <Link href="/sign-in" className={buttonVariants({ variant: 'link' })}>
        {t('backToSignIn')}
      </Link>
    </PublicFrame>
  );
}

export function ResetPasswordScreen() {
  const t = useTranslations('public.reset');
  const token = useFragmentToken();
  const [done, setDone] = useState(false);
  return (
    <PublicFrame title={t('confirmTitle')}>
      {token === '' ? (
        <p role="alert">{t('noToken')}</p>
      ) : done ? (
        <p role="status">{t('done')}</p>
      ) : (
        <ActionDialog
          trigger={t('confirmTitle')}
          title={t('confirmTitle')}
          submitLabel={t('confirmTitle')}
          fields={[{ name: 'password', label: t('newPassword'), type: 'password', hint: t('passwordRule', { count: PASSWORD_MIN_LENGTH }) }]}
          toBody={(v) => ({ token, password: v.password })}
          schema={passwordResetConfirmSchema}
          submit={(body) => apiData('/api/auth/password-reset/confirm', z.unknown(), { method: 'POST', body, csrf: false })}
          onDone={() => setDone(true)}
        />
      )}
      <Link href="/sign-in" className={buttonVariants({ variant: 'link' })}>
        {t('backToSignIn')}
      </Link>
    </PublicFrame>
  );
}
