'use client';

import type { MailDelivery } from '@muxai/contracts';
import { Badge, formatDateTime } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';

const TONES = { QUEUED: 'neutral', SENT: 'success', FAILED: 'danger' } as const;

/** Delivery of the latest mailed link; nothing when it was handed over instead. */
export function MailStatus({ mail }: { mail: MailDelivery | null }) {
  const t = useTranslations('common.mail');
  const locale = useUiLocale();
  if (!mail) return null;
  return (
    <span className="mt-1 block" data-testid="mail-status">
      <Badge tone={TONES[mail.status]} title={formatDateTime(mail.at, locale)}>
        {t(mail.status)}
      </Badge>
      {mail.reason && <span className="mt-0.5 block text-xs text-fg-muted">{t(mail.reason)}</span>}
    </span>
  );
}
