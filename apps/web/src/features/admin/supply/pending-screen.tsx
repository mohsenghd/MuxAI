'use client';

import { useTranslations } from 'next-intl';
import { NotAvailable } from '@/components/page';
import { RequireOperator } from '@/components/require';

/** A Supply subpage whose server side is not built yet. It shows no data. */
export function PendingScreen({ page }: { page: 'overview' | 'routing' | 'renewals' | 'incidents' }) {
  const t = useTranslations('supply.pending');
  return (
    <RequireOperator>
      <NotAvailable title={t(`${page}.title`)} description={t(`${page}.body`)} />
    </RequireOperator>
  );
}
