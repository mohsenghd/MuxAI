'use client';

import { Button } from '@muxai/ui';
import { Languages } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { getPathname, usePathname } from '@/i18n/navigation';
import { LOCALE_COOKIE } from '@/i18n/routing';
import { useUiLocale } from '@/lib/locale';

export function LanguageSwitcher() {
  const t = useTranslations('common');
  const pathname = usePathname();
  const next = useUiLocale() === 'fa' ? 'en' : 'fa';

  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={t('switchLanguageLabel')}
      onClick={() => {
        document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
        // A full load re-renders <html lang dir> and fonts cleanly.
        window.location.assign(getPathname({ href: pathname, locale: next }) + window.location.search);
      }}
    >
      <Languages aria-hidden="true" />
      <span lang={next}>{next === 'fa' ? 'فارسی' : 'English'}</span>
    </Button>
  );
}
