'use client';

import { Badge, type BadgeTone } from '@muxai/ui';
import { useTranslations } from 'next-intl';

const TONES: Record<string, BadgeTone> = {
  ACTIVE: 'success', APPROVED: 'success', HEALTHY: 'success', ready: 'success', ok: 'success', closed: 'success', completed: 'success',
  PENDING: 'warning', PENDING_PAYMENT: 'warning', SUBMITTED: 'warning', NEW: 'warning', degraded: 'warning', half_open: 'warning', not_configured: 'warning',
  SUSPENDED: 'danger', REVOKED: 'danger', REJECTED: 'danger', UNHEALTHY: 'danger', unhealthy: 'danger', down: 'danger', open: 'danger', FAILED: 'danger', PARTIAL: 'warning', INTERRUPTED: 'warning',
};

/** Localized badge for a server enum value (messages/…/enums.json). */
export function Status({ value }: { value: string }) {
  const t = useTranslations('enums');
  return <Badge tone={TONES[value] ?? 'neutral'}>{t.has(value) ? t(value) : value}</Badge>;
}

export function useEnumLabel() {
  const t = useTranslations('enums');
  return (value: string) => (t.has(value) ? t(value) : value);
}
