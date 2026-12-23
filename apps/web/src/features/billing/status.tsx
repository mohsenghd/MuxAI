'use client';

import type { PaymentStatus } from '@muxai/contracts';
import { Badge } from '@muxai/ui';
import { useTranslations } from 'next-intl';

const tone = { REQUESTED: 'neutral', SUBMITTED: 'warning', APPROVED: 'success', REJECTED: 'danger' } as const;

export function PaymentStatusBadge({ status }: { status: PaymentStatus }) {
  const t = useTranslations('billing.paymentStatus');
  return <Badge tone={tone[status]}>{t(status)}</Badge>;
}
