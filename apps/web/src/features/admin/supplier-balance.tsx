'use client';

// The balance a metered seller reports, asked for on demand and never stored. It is money at the
// seller in the seller's currency: shown as sent, never converted and never a quota.
import { supplierBalanceReadDtoSchema, type SupplierBalanceReadDto } from '@muxai/contracts';
import { Badge, Button, Card, CardBody, CardHeader, formatDateTime, Ltr } from '@muxai/ui';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { apiData } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';

/** The kinds whose seller documents a free balance call. */
export const BALANCE_KINDS: readonly string[] = ['deepseek', 'moonshot'];

export function BalanceReading({ read }: { read: SupplierBalanceReadDto }) {
  const t = useTranslations('admin.supplierBalance');
  const locale = useUiLocale();
  if (!read.report)
    return (
      <p className="text-sm text-warning" data-testid="balance-reason">
        {t('notRead')} {read.reason ? t(`reason.${read.reason}`) : ''}
      </p>
    );
  const r = read.report;
  const own = (value: string, currency: string) => <Ltr>{`${value} ${currency}`}</Ltr>;
  return (
    <div className="grid gap-2 text-sm">
      <ul data-testid="supplier-balance">
        {r.balances.map((line) => (
          <li key={line.currency} className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{own(line.total, line.currency)}</span>
            {line.granted !== null && (
              <span className="text-fg-muted">
                {t('granted')} {own(line.granted, line.currency)}
              </span>
            )}
            {line.toppedUp !== null && (
              <span className="text-fg-muted">
                {t('toppedUp')} {own(line.toppedUp, line.currency)}
              </span>
            )}
          </li>
        ))}
      </ul>
      {r.available === false && <Badge tone="danger">{t('unavailableForCalls')}</Badge>}
      <p className="text-xs text-fg-muted">
        {t('notQuota')} {t('readAt', { time: formatDateTime(r.reportedAt, locale) })}
      </p>
    </div>
  );
}

export function SupplierBalance({ providerId }: { providerId: string }) {
  const t = useTranslations('admin.supplierBalance');
  const message = useErrorMessage();
  const read = useMutation({
    mutationFn: () => apiData(`/api/admin/providers/${encodeURIComponent(providerId)}/supplier-balance`, supplierBalanceReadDtoSchema, { method: 'POST' }),
  });
  return (
    <Card>
      <CardHeader
        title={t('title')}
        description={t('hint')}
        actions={
          <Button size="sm" variant="secondary" data-testid="read-balance" loading={read.isPending} onClick={() => read.mutate()}>
            {t('read')}
          </Button>
        }
      />
      {(read.error || read.data) && (
        <CardBody>
          {read.error ? (
            <p role="alert" className="text-sm text-danger">
              {message(read.error)}
            </p>
          ) : (
            <BalanceReading read={read.data!} />
          )}
        </CardBody>
      )}
    </Card>
  );
}
