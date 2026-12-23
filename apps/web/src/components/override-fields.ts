'use client';

import { useTranslations } from 'next-intl';
import type { FieldDef } from './action-dialog.tsx';

/** The operator's explicit decision to sell below the minimum price; the server requires a note. */
export function useOverrideField(): FieldDef {
  const t = useTranslations('admin.pricing');
  return { name: 'overrideMinimumPrice', label: t('override'), hint: t('overrideHint'), type: 'checkbox' };
}
