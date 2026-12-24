'use client';

// An operator without a second factor is refused on guarded actions. There is no code to ask for, so
// wherever that sentence is shown it carries the way to Settings, where the factor is turned on.
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { ApiError } from '@/lib/api/client';

// Refusals whose sentence names another page: the error code, the sentence with its link, the page.
const LINKED = [
  ['SECOND_FACTOR_ENROLMENT_REQUIRED', 'enrolmentRequired', '/settings'],
  ['MANAGED_UNDER_SUPPLY', 'managedUnderSupply', '/admin/supply/connections'],
  ['CREDENTIAL_OF_PROVIDER', 'credentialOfProvider', '/admin/providers'],
  ['PROVIDER_CREDENTIALS_UNREADABLE', 'providerCredentialsUnreadable', '/admin/providers'],
  ['CAPACITY_IN_RECONCILE', 'capacityInReconcile', '/admin/supply/incidents'],
  ['CONNECTION_NOT_RECORDED', 'connectionNotRecorded', '/admin/supply/connections/new'],
] as const;

/** The code may be the error's own or that of the reason of a refused action. */
export const isLinkedRefusal = (error: unknown): boolean => {
  if (!(error instanceof ApiError)) return false;
  const reason = (error.details?.reason as { code?: unknown } | undefined)?.code;
  return LINKED.some(([code]) => code === error.code || code === reason);
};

/** A failure sentence from `useErrorMessage`; a sentence that names a page gets its link. */
export function FailureText({ text }: { text: string }) {
  const errors = useTranslations('errors');
  const common = useTranslations('common');
  const linked = LINKED.find(([code]) => text === errors(code));
  if (!linked) return text;
  return common.rich(linked[1], {
    link: (chunks) => (
      <Link href={linked[2]} className="font-medium underline">
        {chunks}
      </Link>
    ),
  });
}
