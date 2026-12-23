'use client';

// An operator without a second factor is refused on guarded actions. There is no code to ask for, so
// wherever that sentence is shown it carries the way to Settings, where the factor is turned on.
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { ApiError } from '@/lib/api/client';

const CODE = 'SECOND_FACTOR_ENROLMENT_REQUIRED';

export const isEnrolmentRefusal = (error: unknown): boolean => error instanceof ApiError && error.code === CODE;

/** A failure sentence from `useErrorMessage`; the enrolment sentence gets its link. */
export function FailureText({ text }: { text: string }) {
  const errors = useTranslations('errors');
  const common = useTranslations('common');
  if (text !== errors(CODE)) return text;
  return common.rich('enrolmentRequired', {
    link: (chunks) => (
      <Link href="/settings" className="font-medium underline">
        {chunks}
      </Link>
    ),
  });
}
