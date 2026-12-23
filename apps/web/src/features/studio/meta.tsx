'use client';

// Usage and cost of one answer, and the member's allowance. Amounts come from the server.
import type { StudioContextDto, StudioUsageDto } from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger, Money } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';

export function DemoLabel() {
  const t = useTranslations('studio');
  return (
    <Badge tone="warning" className="border border-warning/40 font-semibold">
      <bdi dir="ltr">DEMO</bdi> {t('demoAnswer')}
    </Badge>
  );
}

export function UsageLine({
  usage,
  charged,
  always = false,
}: {
  usage: StudioUsageDto | null;
  charged: string | null;
  /** Say where the cost is recorded even when nothing was reported (a stopped answer). */
  always?: boolean;
}) {
  const t = useTranslations('studio.usage');
  const locale = useUiLocale();
  if (!usage && !charged && !always) return null;
  return (
    <p className="flex flex-wrap gap-x-3 text-xs text-fg-muted">
      {usage && (
        <>
          <span>{t('input', { count: formatInteger(usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens, locale) })}</span>
          <span>{t('output', { count: formatInteger(usage.outputTokens, locale) })}</span>
          {usage.source === 'estimated' && <span>{t('estimated')}</span>}
        </>
      )}
      <span>
        {charged ? (
          <>
            {t('cost')} <Money value={charged} locale={locale} precision="cost" />
          </>
        ) : (
          t('costElsewhere')
        )}
      </span>
    </p>
  );
}

export function Allowance({ context }: { context: StudioContextDto }) {
  const t = useTranslations('studio.allowance');
  const locale = useUiLocale();
  const { allowance } = context;
  if (!allowance) {
    return (
      <p role="status" className="rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning">
        {t(context.allowanceUnavailable ?? 'ALLOWANCE_UNAVAILABLE')}
      </p>
    );
  }
  return (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-border bg-surface px-3 py-2 text-sm">
      <span className="text-fg-muted">{allowance.planName}</span>
      <span>
        {t('remaining')} <Money value={allowance.remaining} locale={locale} className="font-semibold" />{' '}
        {t('of')} <Money value={allowance.limit} locale={locale} />
      </span>
      <span className="text-fg-muted">{t('resets', { date: formatDateTime(allowance.resetAt, locale) })}</span>
    </p>
  );
}
