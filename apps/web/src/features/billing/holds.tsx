'use client';

import { creditHoldsDtoSchema, type CreditHoldsDto } from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatDateTime, Ltr, Money } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

/** Nothing held: the panel is not shown at all. Money strings, so no number arithmetic. */
export const nothingHeld = (data: CreditHoldsDto): boolean =>
  data.holds.length === 0 && !/[1-9]/.test(data.walletHeld + data.allowanceHeld);

export function HoldsList({ data }: { data: CreditHoldsDto }) {
  const t = useTranslations('billing.holds');
  const locale = useUiLocale();
  const totals = (['walletHeld', 'allowanceHeld'] as const).filter((key) => /[1-9]/.test(data[key]));
  return (
    <>
      <CardBody className="grid gap-3">
        <dl className="flex flex-wrap gap-x-8 gap-y-2" data-testid="holds-totals">
          {totals.map((key) => (
            <div key={key}>
              <dt className="text-xs text-fg-muted">{t(key)}</dt>
              <dd className="text-xl font-semibold">
                <Money value={data[key]} locale={locale} precision="cost" />
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-fg-muted">{t('note')}</p>
      </CardBody>
      <DataTable
        testId="holds-table"
        label={t('title')}
        rows={data.holds}
        rowKey={(h) => h.id}
        empty={t('title')}
        columns={[
          { header: t('since'), cell: (h) => formatDateTime(h.since, locale) },
          { header: t('model'), cell: (h) => <Ltr className="break-all">{h.modelId}</Ltr> },
          { header: t('funding'), cell: (h) => t(`fundings.${h.funding}`) },
          { header: t('amount'), cell: (h) => <Money value={h.amount} locale={locale} precision="cost" /> },
          { header: t('reason'), cell: (h) => <span className="block whitespace-normal">{t(`reasons.${h.reason}`)}</span> },
        ]}
      />
      {data.truncated && <CardBody className="text-xs text-fg-muted">{t('truncated')}</CardBody>}
    </>
  );
}

/** Credit held until an operator reviews requests: the workspace's for an admin, one's own for a member. */
export function HeldCredit({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.holds');
  const holds = useQuery({
    queryKey: ['ws', workspaceId, 'holds'],
    queryFn: () => apiData('/api/billing/holds', creditHoldsDtoSchema),
  });
  if (holds.data && nothingHeld(holds.data)) return null;
  return (
    <Card data-testid="held-credit">
      <CardHeader title={t('title')} />
      <QueryState query={holds} rows={2}>
        {(data) => <HoldsList data={data} />}
      </QueryState>
    </Card>
  );
}
