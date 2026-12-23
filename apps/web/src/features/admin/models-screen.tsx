'use client';

import { useTranslations } from 'next-intl';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { SectionTabs } from '@/components/section-tabs';
import { ModelsAndRoutes, RoutingSettings } from './models-routes.tsx';
import { Plans } from './plans.tsx';
import { CustomerPricing } from './pricing.tsx';
import { VolumeDiscounts } from './volume-discounts.tsx';

export function AdminModelsScreen() {
  const t = useTranslations('admin.models');
  return (
    <RequireOperator>
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SectionTabs
        label={t('title')}
        tabs={[
          ['routes', t('tabRoutes'), <ModelsAndRoutes key="r" />],
          ['prices', t('tabPrices'), <CustomerPricing key="p" />],
          ['discounts', t('tabDiscounts'), <VolumeDiscounts key="d" />],
          ['plans', t('tabPlans'), <Plans key="pl" />],
          ['routing', t('tabRouting'), <RoutingSettings key="rt" />],
        ]}
      />
    </RequireOperator>
  );
}
