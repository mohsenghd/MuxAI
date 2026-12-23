'use client';

import {
  acceptInvitationRequestSchema,
  invitationPreviewSchema,
  meResponseSchema,
  PASSWORD_MIN_LENGTH,
  type InvitationPreview,
  type MeResponse,
} from '@muxai/contracts';
import { Button, buttonVariants, ErrorState, formatDateTime, formatInteger, Ltr, SkeletonRows } from '@muxai/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ActionDialog, text } from '@/components/action-dialog';
import { useEnumLabel } from '@/components/status';
import { Link, useRouter } from '@/i18n/navigation';
import { apiData, setCsrfToken } from '@/lib/api/client';
import { ME_KEY, useMe } from '@/lib/api/queries';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { PublicFrame } from './public-frame.tsx';
import { useFragmentToken } from './token.ts';

function Accept({ token, preview }: { token: string; preview: InvitationPreview }) {
  const t = useTranslations('public.invite');
  const locale = useUiLocale();
  const router = useRouter();
  const client = useQueryClient();
  const message = useErrorMessage();
  const me = useMe();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const enter = (next: MeResponse) => {
    setCsrfToken(next.csrfToken);
    client.setQueryData(ME_KEY, next);
    router.replace('/overview');
  };

  if (!preview.accountExists) {
    return (
      <ActionDialog
        trigger={t('createAccount')}
        title={t('createAccount')}
        submitLabel={t('accept')}
        fields={[
          { name: 'name', label: t('name') },
          { name: 'password', label: t('password'), type: 'password', hint: t('passwordRule', { count: formatInteger(PASSWORD_MIN_LENGTH, locale) }) },
        ]}
        toBody={(v) => ({ token, name: text(v, 'name'), password: v.password, locale })}
        schema={acceptInvitationRequestSchema}
        submit={(body) => apiData('/api/public/invitations/accept', meResponseSchema, { method: 'POST', body, csrf: false })}
        onDone={enter}
        // The token is spent by this request; previewing it again would fail.
        refresh={false}
      />
    );
  }
  if (me.data?.user.email === preview.email) {
    return (
      <>
        {failure && <p role="alert" className="text-danger">{failure}</p>}
        <Button
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              enter(await apiData('/api/me/invitations/accept', meResponseSchema, { method: 'POST', body: { token } }));
            } catch (error) {
              setFailure(message(error));
              setBusy(false);
            }
          }}
        >
          {t('accept')}
        </Button>
      </>
    );
  }
  return (
    <>
      <p>{t('signInFirst', { email: preview.email })}</p>
      <Link href="/sign-in" className={buttonVariants()}>
        {t('signIn')}
      </Link>
      <p className="text-xs text-fg-muted">{t('openAgain')}</p>
    </>
  );
}

export function InviteScreen() {
  const t = useTranslations('public.invite');
  const common = useTranslations('common');
  const label = useEnumLabel();
  const locale = useUiLocale();
  const message = useErrorMessage();
  const token = useFragmentToken();
  const preview = useQuery({
    // The token itself stays out of the query key.
    queryKey: ['invite-preview'],
    queryFn: () =>
      apiData('/api/public/invitations/preview', invitationPreviewSchema, { method: 'POST', body: { token }, csrf: false }),
    enabled: !!token,
    // A token is previewed once: after it is accepted the server rejects it.
    staleTime: Infinity,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
    retry: false,
  });

  return (
    <PublicFrame title={t('title')}>
      {token === '' ? (
        <p role="alert">{t('noToken')}</p>
      ) : preview.data ? (
        <>
          <p>
            {t('invitedTo', { workspace: preview.data.workspaceName, role: label(preview.data.role) })}
          </p>
          <p className="text-fg-muted">
            <Ltr>{preview.data.email}</Ltr> · {t('validUntil', { date: formatDateTime(preview.data.expiresAt, locale) })}
          </p>
          <Accept token={token!} preview={preview.data} />
        </>
      ) : preview.error ? (
        <ErrorState title={t('invalid')} description={message(preview.error)} retryLabel={common('retry')} onRetry={() => void preview.refetch()} />
      ) : (
        <SkeletonRows rows={3} label={common('loading')} />
      )}
    </PublicFrame>
  );
}
