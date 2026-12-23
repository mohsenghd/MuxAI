'use client';

// Refusals about a key or a reference name the supplier subscription that has it.
import { supplyAccountSchema } from '@muxai/contracts';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { ApiError, apiData } from '@/lib/api/client';

/** The other subscription a refusal is about: in the reason's parameters or in the details. */
export function accountOfRefusal(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const reason = error.details?.reason as { params?: Record<string, unknown> } | undefined;
  const id = reason?.params?.accountId ?? error.details?.accountId;
  return typeof id === 'string' && id !== '' ? id : null;
}

export function AccountLink({ id }: { id: string }) {
  const t = useTranslations('supply.takeOver');
  // Read by ID: an archived subscription is not in the list.
  const query = useQuery({
    queryKey: ['admin', 'supply', 'account', id],
    queryFn: () => apiData(`/api/admin/supply/accounts/${encodeURIComponent(id)}`, supplyAccountSchema),
    retry: false,
  });
  return (
    <Link href={{ pathname: '/admin/supply/subscriptions', query: { account: id } }} className="font-medium underline" data-testid="refusal-account">
      {t.rich('open', { name: () => <bdi>{query.data?.displayName ?? id}</bdi> })}
    </Link>
  );
}

export function RefusalAccountLink({ error }: { error: unknown }) {
  const id = accountOfRefusal(error);
  return id ? <AccountLink id={id} /> : null;
}
