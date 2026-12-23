'use client';

// The router refuses an account without a planning rate (`cost_unknown`). Wherever that shows, say
// what to do: the rate is set on the account's page under Supply economics.
import { SUPPLY_NO_RATE_MODEL_ID, supplyCostRateSchema, type SupplyAccountDto } from '@muxai/contracts';
import { buttonVariants } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { apiPage } from '@/lib/api/client';
import { BASE, seg } from './shared.tsx';

export function PlanningRateLink({ accountId }: { accountId: string }) {
  const t = useTranslations('supply.planningRate');
  return (
    <Link className="underline" href={`/admin/supply/economics?account=${seg(accountId)}`}>
      {t('set')}
    </Link>
  );
}

/**
 * Shown on an account that has no planning rate in force. Nothing is shown while that is unknown:
 * a failed or pending read is not the same as no rate.
 */
export function PlanningRateNotice({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.planningRate');
  const rates = useQuery({
    queryKey: ['admin', 'supply', 'planning-rate-in-force', a.id],
    queryFn: () => apiPage(`${BASE}/cost-rates`, supplyCostRateSchema, { accountId: a.id, current: 'true', limit: 100 }),
    enabled: a.archivedAt === null,
    retry: false,
  });
  // A version that prices nothing is one marker row: it is not a rate.
  if (a.archivedAt !== null || !rates.data || rates.data.data.some((r) => r.modelId !== SUPPLY_NO_RATE_MODEL_ID)) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-warning px-3 py-2 text-sm" role="status" data-testid="planning-rate-missing">
      <p className="text-warning">{t('missing')}</p>
      <Link className={buttonVariants({ size: 'sm', variant: 'secondary' })} href={`/admin/supply/economics?account=${seg(a.id)}`}>
        {t('set')}
      </Link>
    </div>
  );
}
