'use client';

import { CopyButton, toast } from '@muxai/ui';
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';

/** A value the server returns exactly once (API key secret, invitation or reset link). */
export function SecretBox({ value, warning, testId = 'secret' }: { value: string; warning: string; testId?: string }) {
  const t = useTranslations('common');
  return (
    <div className="grid gap-3">
      <p className="flex items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-warning">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {warning}
      </p>
      <code dir="ltr" data-testid={testId} className="block rounded-md border border-border bg-surface-muted p-3 font-mono text-xs break-all">
        {value}
      </code>
      <div className="flex justify-end">
        <CopyButton value={value} label={t('copy')} copiedLabel={t('copied')} onFailure={() => toast.error(t('copyFailed'))} />
      </div>
    </div>
  );
}
