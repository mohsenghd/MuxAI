'use client';

import type { PaymentDto } from '@muxai/contracts';
import { bpsToPercent, formatToman, formatUsd } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';

/** Amounts exactly as the API returned them; nothing here is recalculated. */
export function PaymentSummary({ payment }: { payment: PaymentDto }) {
  const t = useTranslations('billing.summary');
  const locale = useUiLocale();
  const percent = new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US').format(
    bpsToPercent(payment.taxBps) as Intl.StringNumericLiteral,
  );
  const rows = [
    [t('amount'), formatToman(payment.amountToman, locale)],
    [t('tax', { percent }), formatToman(payment.taxToman, locale)],
    [t('total'), formatToman(payment.totalToman, locale)],
    [t('rate'), formatToman(payment.tomanPerUsd, locale)],
    [t('credit'), formatUsd(payment.creditUsd, locale)],
  ] as const;
  return (
    <dl className="divide-y divide-border rounded-md border border-border">
      {rows.map(([label, value], index) => (
        <div key={label} className={`flex justify-between gap-4 px-3 py-2 ${index === 2 || index === 4 ? 'font-semibold' : ''}`}>
          <dt>{label}</dt>
          <dd className="tabular-nums">
            <bdi>{value}</bdi>
          </dd>
        </div>
      ))}
    </dl>
  );
}
