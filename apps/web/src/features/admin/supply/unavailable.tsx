'use client';

import { EmptyState } from '@muxai/ui';
import { Construction } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { ApiError } from '@/lib/api/client';

/** The server route is not there. Nothing is shown in its place. */
export function UnavailableNote() {
  const t = useTranslations('common');
  return (
    <div className="rounded-lg border border-dashed border-border-strong bg-surface">
      <EmptyState icon={Construction} title={t('notAvailableTitle')} />
    </div>
  );
}

/** A 404 from a whole route means it is not built; other failures keep their retry. */
export const orUnavailable = (error: unknown, content: ReactNode) =>
  error instanceof ApiError && error.status === 404 ? <UnavailableNote /> : content;
