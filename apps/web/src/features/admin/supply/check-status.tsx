'use client';

// The last connection check in words. A seller without a free check answers VERIFICATION_PENDING:
// that is "not checked yet", never a pass and never a failure. An operator's attestation (D-P3-16) is
// not a check either: it is said as such, in the warning tone.
import type { ConnectionCheckDto, SupplyAccountDto } from '@muxai/contracts';
import { Badge, formatDate, formatDateTime, type BadgeTone } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';

const toneOf = (status: ConnectionCheckDto['status']): BadgeTone =>
  status === 'VERIFIED' ? 'success' : ['VERIFICATION_PENDING', 'PENDING_TECHNICAL_ACCESS', 'NOT_CONFIGURED', 'UNKNOWN_UPSTREAM_RESULT', 'RATE_LIMITED'].includes(status) ? 'warning' : 'danger';

export function CheckStatus({ check, attestation }: { check: ConnectionCheckDto | null; attestation?: SupplyAccountDto['attestation'] }) {
  const t = useTranslations('supply-connections.check');
  const locale = useUiLocale();
  const attested = attestation && check?.status !== 'VERIFIED' ? t('attested', { date: formatDate(attestation.at, locale) }) : null;
  // With nothing but a pending check behind it, the attestation is the whole story.
  if (attested && (!check || check.status === 'VERIFICATION_PENDING'))
    return (
      <span data-testid="check-status">
        <Badge className="max-w-full text-start whitespace-normal" tone="warning">{attested}</Badge>
      </span>
    );
  if (!check) return <span className="text-fg-muted">{t('none')}</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-testid="check-status">
      <Badge className="max-w-full text-start whitespace-normal" tone={toneOf(check.status)}>{t(check.status)}</Badge>
      <span className="text-xs text-fg-muted">{formatDateTime(check.checkedAt, locale)}</span>
      {attested && <Badge className="max-w-full text-start whitespace-normal" tone="warning">{attested}</Badge>}
    </span>
  );
}
