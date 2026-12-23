'use client';

import { CopyButton, toast } from '@muxai/ui';
import { Mail, TriangleAlert } from 'lucide-react';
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

/**
 * A single-use invitation or reset link. `value` is null when the server mails it: nobody but the
 * recipient sees it, so the dialog says where it goes instead.
 */
export function LinkResult({
  value,
  email,
  warning,
  testId,
}: {
  value: string | null;
  email: string;
  warning: string;
  testId: string;
}) {
  const t = useTranslations('common');
  if (value !== null) return <SecretBox value={value} warning={warning} testId={testId} />;
  return (
    <p role="status" data-testid={`${testId}-mailed`} className="flex items-start gap-2 rounded-md bg-accent-soft px-3 py-2">
      <Mail className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden="true" />
      <span>
        {t.rich('linkMailed', { address: () => <bdi dir="ltr">{email}</bdi> })}
      </span>
    </p>
  );
}
