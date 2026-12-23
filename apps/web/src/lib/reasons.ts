'use client';

import type { ReasonCode } from '@muxai/contracts';
import { formatDateTime } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useCallback } from 'react';
import { useUiLocale } from './locale.ts';

/** A supply refusal reason as a sentence; `null` when it is unknown or lacks a value it names. */
export function useReason() {
  const t = useTranslations('supply.reasons');
  const values = useTranslations('supply.values');
  const locale = useUiLocale();
  return useCallback(
    (reason: ReasonCode): string | null => {
      if (!t.has(reason.code)) return null;
      const params = Object.fromEntries(
        Object.entries(reason.params ?? {}).map(([name, raw]) => {
          const value = String(raw);
          if (/^\d{4}-\d\d-\d\dT/.test(value)) return [name, formatDateTime(value, locale)];
          return [name, values.has(value) ? values(value) : value];
        }),
      );
      const named = [...String(t.raw(reason.code)).matchAll(/\{(\w+)\}/g)];
      return named.every(([, name]) => name! in params) ? t(reason.code, params) : null;
    },
    [t, values, locale],
  );
}
