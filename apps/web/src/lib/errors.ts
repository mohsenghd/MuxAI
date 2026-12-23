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

/** Field paths of a server VALIDATION_ERROR (`details.issues`), so forms can mark their own fields. */
export function invalidPaths(error: unknown): string[] {
  if (!(error instanceof ApiError) || error.code !== 'VALIDATION_ERROR') return [];
  const issues = error.details?.issues;
  if (!Array.isArray(issues)) return [];
  return issues.flatMap((issue: unknown) =>
    typeof issue === 'object' && issue !== null && 'path' in issue && typeof issue.path === 'string' ? [issue.path] : [],
  );
}
