'use client';

import type { UiLocale } from '@muxai/ui';
import { useLocale } from 'next-intl';

export function useUiLocale(): UiLocale {
  return useLocale() === 'en' ? 'en' : 'fa';
}
