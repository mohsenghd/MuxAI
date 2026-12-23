'use client';

import { meResponseSchema } from '@muxai/contracts';
import { Button } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Languages } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { getPathname, usePathname } from '@/i18n/navigation';
import { LOCALE_COOKIE } from '@/i18n/routing';
import { apiData } from '@/lib/api/client';
import { ME_KEY } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';

export function LanguageSwitcher() {
  const t = useTranslations('common');
  const pathname = usePathname();
  const client = useQueryClient();
  const next = useUiLocale() === 'fa' ? 'en' : 'fa';

  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={t('switchLanguageLabel')}
      onClick={async () => {
        document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
        // Signed in: also saved on the account, which decides the language of links sent to it.
        // Best effort, the cookie above already keeps the choice on this browser.
        if (client.getQueryData(ME_KEY)) {
          await apiData('/api/me', meResponseSchema, { method: 'PATCH', body: { locale: next } }).catch(() => {});
        }
        // A full load re-renders <html lang dir> and fonts cleanly.
        window.location.assign(getPathname({ href: pathname, locale: next }) + window.location.search);
      }}
    >
      <Languages aria-hidden="true" />
      <span lang={next}>{next === 'fa' ? 'فارسی' : 'English'}</span>
    </Button>
  );
}
