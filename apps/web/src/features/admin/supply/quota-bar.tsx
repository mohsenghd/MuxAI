'use client';

import type { QuotaWindowDto } from '@muxai/contracts';
import { Badge, cn, formatDateTime, formatInteger, formatPercent } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';
import { isEstimate, usedBps } from './quota.ts';

/**
 * One window: a progress bar plus, in words, where the figure comes from and how sure it is.
 * `compact` (table cells) keeps the amounts in the tooltip and for screen readers only.
 */
export function QuotaBar({ window, compact = false }: { window: QuotaWindowDto; compact?: boolean }) {
  const t = useTranslations('supply');
  const locale = useUiLocale();
  const bps = usedBps(window);
  const estimate = isEstimate(window);
  const source = t(`values.${window.usageSource}`);
  const confidence = t(`values.confidence_${window.confidence}`);
  const amounts = `${formatInteger(window.consumed, locale)} / ${formatInteger(window.allowance, locale)} ${t(`values.${window.unit}`)}`;
  const held = BigInt(window.reserved) > 0n ? t('quota.reserved', { amount: formatInteger(window.reserved, locale) }) : null;
  const detail = [t(`quota.scopes.${window.scope}`), amounts, held, source, confidence].filter(Boolean).join(' · ');
  return (
    <div className="grid min-w-16 gap-1 text-xs" data-testid="quota-bar" data-estimate={estimate} title={compact ? detail : undefined}>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.floor(bps / 100)}
        aria-label={t('quota.barLabel', { unit: t(`values.${window.unit}`), source })}
        aria-valuetext={`${formatPercent(bps, locale)} · ${detail}`}
        className="h-1.5 overflow-hidden rounded-full bg-surface-muted"
      >
        <div
          className={cn(
            'h-full',
            bps >= 9000 ? 'bg-danger' : bps >= 7500 ? 'bg-warning' : 'bg-accent',
            estimate && 'border-y border-dashed border-fg opacity-50',
          )}
          style={{ width: `${bps / 100}%` }}
        />
      </div>
      <span className={compact ? 'flex flex-wrap items-baseline gap-x-2' : 'contents'}>
        <span className="font-medium whitespace-nowrap">
          {estimate && '≈ '}
          {formatPercent(bps, locale)}
        </span>
        {!compact && <span>{amounts}</span>}
        {!compact && held && <span className="text-fg-muted">{held}</span>}
        {/* Whose limit this is: a shared one does not say what this subscription used itself. */}
        <span className={window.scope === 'ACCOUNT' ? 'text-fg-muted' : 'font-medium text-warning'}>{t(`quota.scopes.${window.scope}`)}</span>
        <span className="text-fg-muted">{compact ? source : `${source} · ${confidence}`}</span>
      </span>
      {window.renews === false && <span className="text-fg-muted">{t('quota.bundle')}</span>}
      {window.stale && <Badge tone="warning">{t('quota.stale')}</Badge>}
      {window.exhaustedUntil && (
        <Badge tone="danger">{t('quota.exhaustedUntil', { time: formatDateTime(window.exhaustedUntil, locale) })}</Badge>
      )}
    </div>
  );
}
