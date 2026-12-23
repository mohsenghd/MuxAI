'use client';

import { EmptyState, ErrorState, SkeletonRows } from '@muxai/ui';
import { Construction } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useErrorMessage } from '@/lib/errors';

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold">{title}</h1>
        {description && <p className="text-fg-muted">{description}</p>}
      </div>
      {actions}
    </div>
  );
}

/** Loading skeleton, error with retry, or the content once data exists. */
export function QueryState<T>({
  query,
  rows,
  children,
}: {
  query: { data: T | undefined; error: unknown; refetch: () => unknown };
  rows?: number;
  children: (data: T) => ReactNode;
}) {
  const t = useTranslations('common');
  const message = useErrorMessage();
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.error) {
    return (
      <ErrorState
        title={t('loadFailed')}
        description={message(query.error)}
        retryLabel={t('retry')}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return <SkeletonRows rows={rows} label={t('loading')} />;
}

export function NotAvailable({ title, description }: { title: string; description?: string }) {
  const t = useTranslations('common');
  return (
    <>
      <PageHeader title={title} />
      <div className="rounded-lg border border-dashed border-border-strong bg-surface">
        <EmptyState icon={Construction} title={t('notAvailableTitle')} description={description ?? t('notAvailableBody')} />
      </div>
    </>
  );
}
