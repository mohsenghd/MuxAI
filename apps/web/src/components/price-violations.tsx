'use client';

import { formatUsd, Ltr } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ApiError } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

const violationSchema = z.object({
  modelId: z.string(),
  routeId: z.string(),
  dimension: z.string(),
  price: z.string(),
  minimum: z.string(),
});
export type PriceViolation = z.infer<typeof violationSchema>;

/** `details.violations` of PRICE_BELOW_MINIMUM; empty for every other error. */
export function priceViolations(error: unknown): PriceViolation[] {
  if (!(error instanceof ApiError) || error.code !== 'PRICE_BELOW_MINIMUM') return [];
  const parsed = z.array(violationSchema).safeParse(error.details?.violations);
  return parsed.success ? parsed.data : [];
}

export function PriceViolations({ violations }: { violations: PriceViolation[] }) {
  const t = useTranslations('admin.pricing');
  const dimensions = useTranslations('admin.prices');
  const locale = useUiLocale();
  if (violations.length === 0) return null;
  const usd = (value: string) => formatUsd(value, locale, { precision: 'cost' });
  return (
    <ul ref={(list) => list?.scrollIntoView?.({ block: 'nearest' })} className="max-h-48 overflow-y-auto rounded-md border border-danger/40 p-2 text-xs" data-testid="price-violations">
      {violations.map((v) => (
        <li key={`${v.routeId}:${v.dimension}`} className="py-1">
          <Ltr className="break-all">{v.modelId}</Ltr> · {dimensions.has(v.dimension) ? dimensions(v.dimension) : v.dimension}:{' '}
          {t('violation', { price: usd(v.price), minimum: usd(v.minimum) })}
          <Ltr className="block break-all text-fg-muted">{v.routeId}</Ltr>
        </li>
      ))}
    </ul>
  );
}
