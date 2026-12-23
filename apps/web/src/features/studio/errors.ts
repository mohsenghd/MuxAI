'use client';

// Studio refusals say why, and when it becomes possible again.
import { formatDateTime } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useCallback } from 'react';
import { ApiError } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';

export interface Failure {
  code: string;
  details?: Record<string, unknown> | undefined;
}

export function toFailure(error: unknown): Failure {
  return error instanceof ApiError ? { code: error.code, details: error.details } : { code: 'UNKNOWN' };
}

export function useStudioError() {
  const t = useTranslations('studio.errors');
  const fallback = useErrorMessage();
  const locale = useUiLocale();
  return useCallback(
    ({ code, details }: Failure): string => {
      const reason = typeof details?.billingCode === 'string' ? details.billingCode : code;
      const resetAt = typeof details?.resetAt === 'string' ? formatDateTime(details.resetAt, locale) : null;
      const retry = typeof details?.retryAfterSeconds === 'number' ? Math.ceil(details.retryAfterSeconds) : null;
      const parts = [t.has(reason) ? t(reason) : fallback(new ApiError(0, reason, reason))];
      if (resetAt) parts.push(t('resetsAt', { date: resetAt }));
      else if (retry !== null) parts.push(t('retryIn', { seconds: retry }));
      return parts.join(' ');
    },
    [t, fallback, locale],
  );
}
