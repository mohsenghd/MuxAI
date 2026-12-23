'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { loginRequestSchema, type LoginRequest } from '@muxai/contracts';
import { Badge, Button, Card, Field, Input, Logo, normalizeDigits } from '@muxai/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { LanguageSwitcher } from '@/components/language-switcher';
import { Link, useRouter } from '@/i18n/navigation';
import { ApiError, setCsrfToken } from '@/lib/api/client';
import { api } from '@/lib/api/endpoints';
import { ME_KEY, useMe } from '@/lib/api/queries';
import { useErrorMessage } from '@/lib/errors';

export function SignInForm() {
  const t = useTranslations('auth');
  const router = useRouter();
  const client = useQueryClient();
  const message = useErrorMessage();
  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta, retry: false });
  const me = useMe();
  const form = useForm<LoginRequest>({
    resolver: zodResolver(loginRequestSchema),
    defaultValues: { email: '', password: '' },
  });
  const login = useMutation({
    mutationFn: api.login,
    gcTime: 0,
    onSuccess: (data) => {
      client.clear();
      setCsrfToken(data.csrfToken);
      client.setQueryData(ME_KEY, data);
    },
  });

  // Asked for only after the password was accepted and the account has a second factor.
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState('');
  const loginCode = login.error instanceof ApiError ? login.error.code : null;
  if (!needsCode && loginCode === 'SECOND_FACTOR_REQUIRED') setNeedsCode(true);

  // Covers both a fresh login and a visitor who already has a session.
  const user = me.data;
  useEffect(() => {
    if (!user) return;
    router.replace(user.activeWorkspaceId === null && user.user.isPlatformOperator ? '/admin/payments' : '/overview');
  }, [user, router]);

  const { errors } = form.formState;
  // Being asked for the code is the next step, not a failure.
  const failure =
    login.error && loginCode !== 'SECOND_FACTOR_REQUIRED'
      ? loginCode === 'INVALID_CREDENTIALS'
        ? t('invalidCredentials')
        : message(login.error)
      : null;

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex items-center justify-between px-4 py-3 sm:px-8">
        <Link href="/" className="rounded-md">
          <Logo />
        </Link>
        <LanguageSwitcher />
      </header>
      <main className="grid flex-1 place-items-center px-4 py-8">
        <Card className="w-full max-w-sm p-6">
          <div className="mb-5">
            <div className="flex items-center justify-between gap-2">
              <h1 className="text-lg font-semibold">{t('title')}</h1>
              {meta.data?.mode === 'demo' && (
                <Badge tone="warning">
                  <bdi dir="ltr">DEMO</bdi>
                </Badge>
              )}
            </div>
            <p className="text-fg-muted">{t('subtitle')}</p>
          </div>
          <form
            className="grid grid-cols-1 gap-4"
            noValidate
            onSubmit={form.handleSubmit((values) => login.mutate(needsCode ? { ...values, code: normalizeDigits(code).trim() } : values))}
          >
            <Field id="email" label={t('email')} error={errors.email && t('emailInvalid')}>
              <Input
                id="email"
                type="email"
                dir="ltr"
                autoComplete="username"
                aria-invalid={!!errors.email}
                aria-describedby={errors.email ? 'email-error' : undefined}
                {...form.register('email')}
              />
            </Field>
            <Field id="password" label={t('password')} error={errors.password && t('passwordRequired')}>
              <Input
                id="password"
                type="password"
                dir="ltr"
                autoComplete="current-password"
                aria-invalid={!!errors.password}
                aria-describedby={errors.password ? 'password-error' : undefined}
                {...form.register('password')}
              />
            </Field>
            {needsCode && (
              <Field id="code" label={t('code')} hint={t('codeHint')}>
                <Input id="code" dir="ltr" inputMode="text" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
              </Field>
            )}
            {failure && (
              <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
                {failure}
              </p>
            )}
            <Button type="submit" data-testid="sign-in-submit" size="lg" loading={login.isPending}>
              {t('submit')}
            </Button>
          </form>
          <p className="mt-3">
            <Link href="/forgot-password" className="text-accent underline-offset-4 hover:underline">
              {t('forgot')}
            </Link>
          </p>
          <p className="mt-3 text-xs text-fg-muted">{t('noSelfSignup')}</p>
        </Card>
      </main>
    </div>
  );
}
