'use client';

import type { NotificationDto } from '@muxai/contracts';
import { formatDate, formatInteger, formatPercent, formatUsd } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';

/**
 * The server stores a kind and raw parameters; the sentence is built here. A kind or parameter set
 * this build does not know falls back to a generic sentence that names the kind.
 */
export function useNotificationText() {
  const t = useTranslations('notifications');
  const locale = useUiLocale();
  return ({ kind, params }: Pick<NotificationDto, 'kind' | 'params'>): string => {
    const values: Record<string, string | number> = {};
    for (const [name, value] of Object.entries(params)) {
      if (name.endsWith('Usd')) values[name] = formatUsd(String(value), locale);
      else if (name === 'daysLeft') values[name] = formatInteger(Number(value), locale);
      else if (name === 'count') values[name] = Number(value); // a number, so the sentence can be plural
      else if (name === 'resetAt' || name === 'expiresAt' || name === 'expiredAt' || name === 'oldestSince') values[name] = formatDate(String(value), locale);
      else if (name === 'thresholdPercent') values[name] = formatPercent(Number(value) * 100, locale);
      else if (name === 'scope') values[name] = t.has(`scopes.${value}`) ? t(`scopes.${value}`) : String(value);
      else values[name] = String(value);
    }
    // A subscription payment adds no wallet credit, so its amount is left out rather than shown as zero.
    const noCredit = kind.startsWith('payment.') && !/[1-9]/.test(String(params.creditUsd ?? ''));
    // An exchange rate that was never dated has no expiry to name.
    const undated = kind.startsWith('billing.exchange_rate_') && !values.expiresAt;
    const key = noCredit ? `noCredit.${kind}` : undated ? 'undatedRate' : `kinds.${kind}`;
    const known = t.has(key) && [...t.raw(key).matchAll(/\{(\w+)(?=[,}])/g)].every((m) => m[1]! in values);
    return known ? t(key, values) : t('unknownKind', { kind });
  };
}
