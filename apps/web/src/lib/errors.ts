'use client';

import { useTranslations } from 'next-intl';
import { useCallback } from 'react';
import { ApiError } from './api/client.ts';

/** Maps stable server error codes to localized messages with a generic fallback. */
export function useErrorMessage() {
  const t = useTranslations('errors');
  return useCallback(
    (error: unknown): string => {
      const code = error instanceof ApiError ? error.code : 'UNKNOWN';
      return t.has(code) ? t(code) : t('UNKNOWN');
    },
    [t],
  );
}
