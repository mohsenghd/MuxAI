'use client';

import { CopyButton, Ltr, toast } from '@muxai/ui';
import { useTranslations } from 'next-intl';

/** A long identifier cut to one line, with the full value on hover and a copy button. */
export function Reference({ value }: { value: string }) {
  const t = useTranslations('common');
  return (
    <span className="flex items-center gap-1">
      <Ltr title={value} className="block max-w-32 truncate text-xs text-fg-muted">
        {value}
      </Ltr>
      <CopyButton
        value={value}
        label=""
        copiedLabel=""
        variant="ghost"
        aria-label={`${t('copy')} ${value}`}
        onFailure={() => toast.error(t('copyFailed'))}
      />
    </span>
  );
}
