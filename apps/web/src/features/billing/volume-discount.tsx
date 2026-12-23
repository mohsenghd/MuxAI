'use client';

import { workspaceVolumeDiscountDtoSchema } from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatDate, Money, formatPercent } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { QueryState } from '@/components/page';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

/** The workspace's own tier for this UTC month (admins only). */
export function VolumeDiscountCard({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.volume');
  const locale = useUiLocale();
  const discount = useQuery({
    queryKey: ['ws', workspaceId, 'volume-discount'],
    queryFn: () => apiData('/api/billing/volume-discount', workspaceVolumeDiscountDtoSchema),
  });
  return (
    <Card data-testid="volume-discount">
      <CardHeader title={t('title')} />
      <QueryState query={discount} rows={2}>
        {(data) =>
          data.tiers.length === 0 ? (
            <CardBody className="text-fg-muted">{t('none')}</CardBody>
          ) : (
            <CardBody className="grid gap-2">
              <p>
                {t('current', { percent: formatPercent(data.currentDiscountBps, locale) })} · {t('monthlySpend')}{' '}
                <Money value={data.monthlySpend} locale={locale} precision="cost" />
              </p>
              <ul className="text-sm text-fg-muted">
                {data.tiers.map((tier) => (
                  <li key={tier.minMonthlySpend}>
                    {t('tierFrom')} <Money value={tier.minMonthlySpend} locale={locale} />:{' '}
                    <bdi>{formatPercent(tier.discountBps, locale)}</bdi>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-fg-muted">{t('resets', { date: formatDate(data.resetAt, locale) })}</p>
            </CardBody>
          )
        }
      </QueryState>
    </Card>
  );
}
