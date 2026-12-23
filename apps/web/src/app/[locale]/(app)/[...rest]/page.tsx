'use client';

import { useTranslations } from 'next-intl';
import { NotAvailable } from '@/components/page';
import { adminNav, customerNav, resellerNav } from '@/components/nav';
import { RequireOperator } from '@/components/require';
import { usePathname } from '@/i18n/navigation';

/** Screens listed in the navigation that are not built yet, and unknown addresses. */
export default function UnbuiltPage() {
  const t = useTranslations('common');
  const pathname = usePathname();
  const item = [...customerNav, ...resellerNav, ...adminNav].find((entry) => entry.href === pathname);
  const content = item ? (
    <NotAvailable title={t(`nav.${item.label}`)} />
  ) : (
    <NotAvailable title={t('pageNotFound')} description={t('pageNotFoundBody')} />
  );
  return pathname.startsWith('/admin') ? <RequireOperator>{content}</RequireOperator> : content;
}
