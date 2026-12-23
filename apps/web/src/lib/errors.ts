'use client';

import { reasonCodeSchema } from '@muxai/contracts';
import { formatDateTime } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useCallback } from 'react';
import { ApiError } from './api/client.ts';
import { useUiLocale } from './locale.ts';
import { useReason } from './reasons.ts';

/** Maps stable server error codes to localized messages with a generic fallback. */
export function useErrorMessage() {
  const t = useTranslations('errors');
  const sentence = useReason();
  const locale = useUiLocale();
  return useCallback(
    (error: unknown): string => {
      const code = error instanceof ApiError ? error.code : 'UNKNOWN';
      // A refused supply action says why in its reason; that says more than the error code.
      const reason = error instanceof ApiError ? reasonCodeSchema.safeParse(error.details?.reason) : null;
      if (reason?.success) {
        const said = sentence(reason.data);
        if (said) return said;
      }
      const until = error instanceof ApiError ? error.details?.until : undefined;
      if (code === 'LIMIT_EXHAUSTED' && typeof until === 'string') return t('LIMIT_EXHAUSTED_UNTIL', { until: formatDateTime(until, locale) });
      if (t.has(code)) return t(code);
      // A conflict this build has no words for yet still says that it is one, and which.
      return error instanceof ApiError && error.status === 409 ? t('CONFLICT_UNNAMED', { code }) : t('UNKNOWN');
    },
    [t, sentence, locale],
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
