'use client';

import type { ExportKind } from '@muxai/contracts';
import { buttonVariants } from '@muxai/ui';
import { Download } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { API_URL } from '@/lib/api/client';

/** The server builds the file from the full history; the browser sends its session cookie. */
export function ExportLink({ kind }: { kind: ExportKind }) {
  const t = useTranslations('billing');
  return (
    <div className="flex justify-end px-4 pt-3">
      <a
        className={buttonVariants({ variant: 'secondary', size: 'sm' })}
        href={`${API_URL}/api/billing/exports/${kind}`}
        data-testid={`export-${kind}`}
      >
        <Download aria-hidden="true" />
        {t('exportCsv')}
      </a>
    </div>
  );
}
