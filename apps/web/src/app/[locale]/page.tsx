import { buttonVariants, Logo } from '@muxai/ui';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { LanguageSwitcher } from '@/components/language-switcher';
import { Link } from '@/i18n/navigation';

export default async function LandingPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('common');
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex items-center justify-between border-b border-border bg-surface px-4 py-3 sm:px-8">
        <Logo />
        <LanguageSwitcher />
      </header>
      <main className="mx-auto grid w-full max-w-3xl flex-1 content-center gap-4 px-4 py-16">
        <h1 className="text-3xl font-semibold text-balance">{t('tagline')}</h1>
        <p className="max-w-xl text-base text-fg-muted">{t('landingBody')}</p>
        <div>
          <Link href="/sign-in" className={buttonVariants({ size: 'lg' })}>
            {t('signIn')}
          </Link>
        </div>
      </main>
    </div>
  );
}
